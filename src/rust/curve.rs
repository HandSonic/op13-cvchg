// SPDX-License-Identifier: GPL-2.0-only
//! Device-local UFCS profiles. The editor never supplies rows, offsets or limits.
//! Only exact normal-temperature tables from the enabled Oplus UFCS DT are used.
use crate::device::{dt_path_enabled, parse_fdt_u32_be_vec};
use crate::sys::{read_trimmed, write_atomic, DirLock, SysEnv};
use crate::units::BusMa;
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};

const FILE: &str = "ufcs-curve.conf";
const BUCKETS: [&str; 6] = ["min", "low", "mid_low", "mid", "mid_high", "high"];
const TEMPS: [&str; 2] = ["normal_high", "normal_low"];
const MAX_WIRE: usize = 4094;

#[derive(Clone, Debug)]
struct Table {
    rows: Vec<[u32; 5]>,
    // One profile may serve multiple SOC buckets at the same temperature.
    labels: Vec<(u32, u32, usize)>,
}

#[derive(Default)]
struct Catalog {
    tables: Vec<Table>,
    schema: String,
    defaults: Vec<u32>,
    limits: Vec<u32>,
    legacy: bool,
}

// Used only for the original v37 bounds and lossless import. Never use these
// values to fabricate a device tree, select a row by count, or bypass a match.
fn known_rows(rows: &[[u32; 5]], size: usize) -> bool {
    const MA: [u32; 22] = [
        10900, 10000, 9100, 8500, 8000, 7500, 7000, 6500, 6400, 6000, 5600, 5500, 5000, 4800, 4500,
        4000, 3500, 3000, 2500, 2000, 1500, 1100,
    ];
    const MV: [u32; 13] = [
        4110, 4120, 4120, 4120, 4330, 4330, 4330, 4330, 4470, 4470, 4530, 4530, 4530,
    ];
    let long = if matches!(size, 21 | 9 | 5 | 2) {
        21
    } else {
        22
    };
    rows.len() == size
        && size <= long
        && rows.iter().enumerate().all(|(i, row)| {
            let j = long - size + i;
            let end = i + 1 == size;
            let ma = if end && long == 21 { 1700 } else { MA[j] };
            *row == [
                11000,
                if end {
                    4570
                } else {
                    MV.get(j).copied().unwrap_or(4560)
                },
                ma,
                u32::from(end),
                if j == 0 { 30 } else { 0 },
            ]
        })
}

fn table_at(root: &Path, path: &Path) -> Option<Vec<[u32; 5]>> {
    if !dt_path_enabled(root, path) {
        return None;
    }
    let raw = parse_fdt_u32_be_vec(path)?;
    if raw.len() % 5 != 0 || !(5..=160).contains(&raw.len()) {
        return None;
    }
    let mut rows = Vec::new();
    let mut prev = 13700;
    for (i, v) in raw.chunks_exact(5).enumerate() {
        let r: [u32; 5] = v.try_into().ok()?;
        if !(5000..=22000).contains(&r[0])
            || !(3800..=4700).contains(&r[1])
            || !(500..=prev).contains(&r[2])
            || r[2] % 50 != 0
            || r[3] != u32::from((i + 1) * 5 == raw.len())
            || r[4] > 65535
        {
            return None;
        }
        rows.push(r);
        prev = r[2];
    }
    Some(rows)
}

fn join_values(values: &[u32]) -> String {
    values
        .iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",")
}

// Revision markers detect concurrent edits. The kernel separately compares
// every original field, including flags and timers, before changing a row.
fn revision(input: &str) -> String {
    let sum = input.bytes().fold(0xcbf29ce484222325u64, |x, b| {
        (x ^ u64::from(b)).wrapping_mul(0x100000001b3)
    });
    format!("{sum:016x}")
}

fn config_path(env: &SysEnv) -> PathBuf {
    env.mod_dir.join(FILE)
}

fn read_config(env: &SysEnv) -> String {
    match fs::read_to_string(config_path(env)) {
        Ok(v) if v.len() <= 2048 && v.lines().count() == 1 => v.trim_end().to_owned(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        _ => "!".to_owned(),
    }
}

impl Catalog {
    fn detect(env: &SysEnv) -> Option<Self> {
        let root = &env.dt_root;
        let mut locations = [
            "soc/oplus,ufcs_charge",
            "oplus,ufcs_charge",
            "soc/oplus_chg/oplus,ufcs_charge",
        ]
        .into_iter()
        .map(|name| root.join(name).join("ufcs_charge_oplus_strategy"))
        .filter(|p| p.is_dir() && dt_path_enabled(root, &p.join("oplus,soc_range")));
        let dir = locations.next()?;
        if locations.next().is_some() {
            return None;
        }
        let soc = parse_fdt_u32_be_vec(&dir.join("oplus,soc_range"))?;
        if soc.len() != BUCKETS.len() + 1 || soc.windows(2).any(|p| p[0] >= p[1] || p[1] > 100) {
            return None;
        }
        let mut catalog = Catalog::default();
        for (i, bucket) in BUCKETS.iter().enumerate() {
            let node = dir.join(format!("strategy_soc_range_{bucket}"));
            for (j, temp) in TEMPS.iter().enumerate() {
                let Some(rows) = table_at(root, &node.join(format!("strategy_temp_{temp}"))) else {
                    continue;
                };
                let label = (soc[i], soc[i + 1], j);
                if let Some(t) = catalog.tables.iter_mut().find(|t| t.rows == rows) {
                    if let Some(prev) = t.labels.last_mut() {
                        if prev.1 == soc[i] && prev.2 == j {
                            prev.1 = soc[i + 1];
                            continue;
                        }
                    }
                    t.labels.push(label);
                } else {
                    catalog.tables.push(Table {
                        rows,
                        labels: vec![label],
                    });
                }
            }
        }
        if catalog.tables.is_empty() {
            return None;
        }
        // A complete duplicate in a non-normal temperature zone cannot be
        // disambiguated at callback entry. Do not expose it as a writable table.
        let mut other = Vec::new();
        for bucket in BUCKETS {
            let node = dir.join(format!("strategy_soc_range_{bucket}"));
            if !node.is_dir() {
                continue;
            }
            for entry in fs::read_dir(node).ok()? {
                let entry = entry.ok()?;
                let name = entry.file_name();
                let Some(t) = name.to_str()?.strip_prefix("strategy_temp_") else {
                    continue;
                };
                if TEMPS.contains(&t) {
                    continue;
                }
                if let Some(rows) = table_at(root, &entry.path()) {
                    other.push(rows);
                }
            }
        }
        catalog.tables.retain(|t| !other.contains(&t.rows));
        let sizes = [21, 22, 9, 8, 5, 6, 2, 3];
        catalog.legacy = catalog.tables.len() == sizes.len()
            && catalog
                .tables
                .iter()
                .zip(sizes)
                .all(|(t, n)| known_rows(&t.rows, n));
        for t in &catalog.tables {
            let n = t.rows.len();
            let verified = matches!(n, 21 | 22) && known_rows(&t.rows, n);
            for (i, row) in t.rows.iter().enumerate() {
                let limit = match i {
                    0..=10 if verified => 10900,
                    11 if verified => 8500,
                    12 if verified => 6400,
                    _ => row[2],
                };
                catalog.defaults.push(row[2]);
                catalog.limits.push(limit);
            }
        }
        if catalog.tables.is_empty() || catalog.tables.len() > 12 || catalog.defaults.len() > 128 {
            return None;
        }
        let wire = catalog.wire(&catalog.limits);
        if wire.len() > MAX_WIRE {
            return None;
        }
        catalog.schema = revision(&format!("{}|{}", catalog.metadata(), wire));
        Some(catalog)
    }

    fn metadata(&self) -> String {
        let mut s = String::new();
        let mut k = 0;
        for t in &self.tables {
            if !s.is_empty() {
                s.push(';');
            }
            for (i, (lo, hi, j)) in t.labels.iter().enumerate() {
                if i != 0 {
                    s.push(',');
                }
                let _ = write!(s, "{lo}-{hi}-{j}");
            }
            for [v, m, a, _, sec] in &t.rows {
                let _ = write!(s, ":{v},{m},{a},{sec},{}", self.limits[k]);
                k += 1;
            }
        }
        s
    }

    fn wire(&self, values: &[u32]) -> String {
        let mut s = String::new();
        let mut k = 0;
        for table in &self.tables {
            if !s.is_empty() {
                s.push(';');
            }
            let _ = write!(s, "{}", table.rows.len());
            for [v, m, a, f, t] in &table.rows {
                let _ = write!(s, ",{v},{m},{a},{f},{t},{}", values[k]);
                k += 1;
            }
        }
        s
    }

    fn parse(&self, csv: &str) -> Option<Vec<u32>> {
        if csv.len() > 768 {
            return None;
        }
        let mut parts = csv.split(',');
        let mut out = Vec::with_capacity(self.defaults.len());
        for t in &self.tables {
            let mut prev = 13700;
            for _ in &t.rows {
                let item = parts.next()?;
                let value = item.parse::<u32>().ok()?;
                if item.len() > 5
                    || item.starts_with(['0', '+'])
                    || !(500..=self.limits[out.len()].min(prev)).contains(&value)
                    || value % 50 != 0
                {
                    return None;
                }
                out.push(value);
                prev = value;
            }
        }
        parts.next().is_none().then_some(out)
    }

    fn decode(&self, raw: &str) -> Option<(bool, Vec<u32>)> {
        if raw.is_empty() {
            return Some((false, self.defaults.clone()));
        }
        let mut fields = raw.split(' ');
        let enabled = match fields.next()? {
            "0" => false,
            "1" => true,
            _ => return None,
        };
        let first = fields.next()?;
        let csv = if first == self.schema {
            fields.next()?
        } else if self.legacy {
            first
        } else {
            return None;
        };
        if fields.next().is_some() {
            return None;
        }
        Some((enabled, self.parse(csv)?))
    }

    fn response(&self, raw: &str) -> String {
        let data = self.decode(raw);
        let valid = u8::from(data.is_some());
        let (on, v) = data.unwrap_or_else(|| (false, self.defaults.clone()));
        format!("RESULT=ok\nCURVE_SCHEMA={}\nCURVE_REV={}\nCURVE_META={}\nCURVE_ENABLED={}\nCURVE_VALID={valid}\nCURVE_DATA={}\n",
            self.schema,revision(raw),self.metadata(),u8::from(on),join_values(&v))
    }
}

pub fn command(env: &SysEnv, args: Option<&[String]>) -> (i32, String) {
    let fail = |code: &str| (1, format!("RESULT=err\nCODE={code}\n"));
    let Some(cat) = Catalog::detect(env) else {
        return fail("curve_unsupported");
    };
    if let Some(fields) = args {
        let [flag, schema, rev, csv] = fields else {
            return fail("curve_invalid");
        };
        if !matches!(flag.as_str(), "0" | "1") || schema != &cat.schema || cat.parse(csv).is_none()
        {
            return fail("curve_invalid");
        }
        let Some(_lock) = DirLock::acquire(env.conf_lock_dir(), 40) else {
            return fail("lock_busy");
        };
        if &revision(&read_config(env)) != rev {
            return fail("curve_stale");
        }
        let line = format!("{flag} {schema} {csv}");
        if write_atomic(&config_path(env), &format!("{line}\n"), 0o600, true).is_err()
            || read_config(env) != line
        {
            return fail("curve_save_failed");
        }
        return (0, cat.response(&line));
    }
    (0, cat.response(&read_config(env)))
}

// This observation augments (never replaces) hardware votes. STEP may already
// have advanced past the probe's entry sample, so honor the lower value.
pub fn vote_limit(content: &str) -> Option<BusMa> {
    use crate::sys::{parse_votable_status_line, VotableStatusLine};
    let mut min = i64::MAX;
    let mut step = false;
    for line in content.lines() {
        match parse_votable_status_line(line) {
            VotableStatusLine::Vote {
                client,
                enabled: true,
                val,
            } if client != "DEBUG_FORCE_CLIENT" => {
                if val < 0 {
                    return None;
                }
                step |= client == "STEP_VOTER";
                min = min.min(val);
            }
            VotableStatusLine::Malformed => return None,
            _ => {}
        }
    }
    step.then_some(BusMa(min))
}

#[derive(Default)]
struct State {
    rows: i32,
    level: i32,
    ma: i32,
    skips: i32,
    index: i32,
    ready: bool,
}

impl State {
    fn sample(env: &SysEnv) -> Option<Self> {
        let raw = read_trimmed(&env.cvchg_param_dir.join("ufcs_curve_stat"))?;
        let mut fields = raw.split_ascii_whitespace();
        let mut num = || fields.next()?.parse::<i32>().ok();
        let s = Self {
            rows: num()?,
            level: num()?,
            ma: num()?,
            skips: num()?,
            index: num()?,
            ready: num()? == 1,
        };
        if fields.next().is_some() || s.skips < 0 {
            return None;
        }
        if (s.rows, s.level, s.ma, s.index) == (0, -1, 0, -1)
            || ((1..=32).contains(&s.rows)
                && (0..s.rows).contains(&s.level)
                && (0..12).contains(&s.index)
                && (500..=13700).contains(&s.ma)
                && s.ma % 50 == 0)
        {
            Some(s)
        } else {
            None
        }
    }
}

// Only a session with an enabled and validated device-local configuration
// reads the kernel profile. The DT is not walked on every control tick.
#[derive(Default)]
pub struct Runtime {
    cached: String,
    wire: Option<String>,
    acknowledged: bool,
    observed_clear: bool,
    pub limit: Option<BusMa>,
}

impl Runtime {
    pub fn observe(&mut self, env: &SysEnv, ufcs: bool, vote: Option<BusMa>) -> Option<BusMa> {
        self.limit = None;
        self.acknowledged = false;
        self.observed_clear = false;
        if !ufcs || env.dry_run || env.mod_dir.join("disable").exists() {
            return None;
        }
        let raw = read_config(env);
        if self.cached != raw {
            self.wire = None;
            self.cached = raw;
            if self.cached.starts_with("1 ") {
                let catalog = Catalog::detect(env)?;
                let (true, profile) = catalog.decode(&self.cached)? else {
                    return None;
                };
                self.wire = Some(catalog.wire(&profile));
            }
        }
        let wire = self.wire.as_ref()?;
        let state = State::sample(env).filter(|v| v.ready && v.skips == 0)?;
        let current = read_trimmed(&env.cvchg_param_dir.join("ufcs_curve"))?;
        self.observed_clear = current == "0";
        self.acknowledged = current == *wire;
        // A missing or malformed active vote must not be replaced by a forced high current.
        let mut bound = vote.unwrap_or(BusMa(0));
        if state.rows > 0 {
            bound = BusMa(bound.0.min(i64::from(state.ma)));
        }
        self.limit = Some(bound);
        self.limit
    }

    pub fn sync(&mut self, env: &SysEnv, allow: bool) -> bool {
        if env.dry_run {
            return true;
        }
        let path = env.cvchg_param_dir.join("ufcs_curve");
        if !allow {
            self.acknowledged = false;
            self.limit = None;
            if std::mem::take(&mut self.observed_clear) || !path.exists() {
                return true;
            }
            if read_trimmed(&path).as_deref() == Some("0") {
                return true;
            }
            return store_verified(&path, "0");
        }
        let Some(wire) = self.wire.as_deref() else {
            return false;
        };
        self.observed_clear = false;
        if !self.acknowledged {
            self.acknowledged = store_verified(&path, wire);
        }
        self.acknowledged
    }
}

fn store_verified(path: &Path, desired: &str) -> bool {
    // sysfs always returns one newline-terminated value. Simulate truncation
    // on ordinary test files via OpenOptions without ever creating a node.
    use std::io::Write;
    fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(path)
        .and_then(|mut f| f.write_all(format!("{desired}\n").as_bytes()))
        .is_ok()
        && read_trimmed(path).as_deref() == Some(desired)
}

pub fn append_status(env: &SysEnv, out: &mut String) {
    let raw = read_config(env);
    let mut enabled = false;
    let mut valid = raw.is_empty();
    let mut wanted = String::from("0");
    if !raw.is_empty() {
        if let Some(catalog) = Catalog::detect(env) {
            if let Some((on, values)) = catalog.decode(&raw) {
                valid = true;
                enabled = on;
                if on {
                    wanted = catalog.wire(&values);
                }
            }
        }
    }
    let live = read_trimmed(&env.cvchg_param_dir.join("ufcs_curve"));
    let stat = State::sample(env).unwrap_or(State {
        index: -1,
        level: -1,
        ..State::default()
    });
    let active = live.as_ref().is_some_and(|s| !s.is_empty() && s != "0");
    let sync = live.as_ref() == Some(&wanted);
    let ready = live.is_some() && stat.ready;
    let force = read_trimmed(&env.vot_dir.join("UFCS_CURR/force_active")).as_deref() == Some("1");
    let _=writeln!(out,"CURVE_ENABLED={}\nCURVE_VALID={}\nCURVE_READY={}\nCURVE_ACTIVE={}\nCURVE_SYNC={}\nCURVE_REV={}",
        u8::from(enabled),u8::from(valid),u8::from(ready),u8::from(active),u8::from(sync),revision(&raw));
    let _=writeln!(out,"CURVE_ROWS={}\nCURVE_LEVEL={}\nCURVE_MA={}\nCURVE_SKIPS={}\nCURVE_INDEX={}\nCURVE_FORCE={}\nCURVE_DRY_RUN={}",
        stat.rows,stat.level,stat.ma,stat.skips,stat.index,u8::from(force),u8::from(env.dry_run));
}
