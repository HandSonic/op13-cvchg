/* SPDX-License-Identifier: GPL-2.0-only */
/* UFCS current profiles. The sysfs parameter mutex serializes set/get.
 * Parse into the inactive bank, then only swap indices under puc_lock.
 * Wire: n,vbus,mv,stock_ma,exit,seconds,requested_ma,...;n,... or 0.
 * Each device supplies its own complete factory rows. No kernel addresses
 * or slot offsets are accepted from userspace. */
#define CURVE_TABLES 12
#define CURVE_ROWS 128
#define CURVE_WIRE 4094
#define PUC_ROW_IBUS 8
struct curve_row {
	u16 vbus, mv, ma, end, seconds, want;
};
struct curve_table {
	u16 n, first;
};
struct curve_bank {
	u16 count;
	struct curve_table tables[CURVE_TABLES];
	struct curve_row row[CURVE_ROWS];
	char wire[CURVE_WIRE + 1];
};
static struct curve_bank curve_banks[2];
static int curve_slot, curve_match = -1, curve_level = -1;
static int curve_restore_skips;
static unsigned long curve_rows;
static u32 curve_changed;
static bool curve_on;

/* Skip further writes after a failed restoration. Userspace exposes the count
 * and must not present a partially restored table as a successful update. */
static bool curve_ready(void)
{
	return READ_ONCE(puc_kp_ok) && curve_layout_ok &&
	       !atomic_read(&puc_poisoned) && !READ_ONCE(curve_restore_skips);
}

static int curve_num(const char **p, u16 *out)
{
	const char *s = *p;
	u32 v = 0;

	if (*s < '0' || *s > '9' || (*s == '0' && s[1] >= '0' && s[1] <= '9'))
		return -EINVAL;
	do {
		v = v * 10 + *s++ - '0';
		if (v > 65535)
			return -EINVAL;
	} while (*s >= '0' && *s <= '9');
	*out = v;
	*p = s;
	return 0;
}

/* Only the two fully verified legacy profiles retain the v37 edit range.
 * Other profiles can lower individual rows up to their own stock value. */
static bool curve_legacy(const struct curve_row *r, u16 n)
{
	static const u16 ma[] = { 10900,10000,9100,8500,8000,7500,7000,6500,
		6400,6000,5600,5500,5000,4800,4500,4000,3500,3000,2500,2000,1500,1100 };
	static const u16 mv[] = { 4110,4120,4120,4120,4330,4330,4330,4330,
		4470,4470,4530,4530,4530 };
	int i;

	if (n != 21 && n != 22)
		return false;
	for (i = 0; i < n; i++) {
		u16 v = i == n-1 ? 4570 : i < 13 ? mv[i] : 4560;
		u16 a = i == 20 && n == 21 ? 1700 : ma[i];

		if (r[i].vbus != 11000 || r[i].mv != v || r[i].ma != a ||
		    r[i].end != (i == n-1) || r[i].seconds != (i ? 0 : 30))
			return false;
	}
	return true;
}

static int curve_parse(const char *buf, struct curve_bank *dst)
{
	const char *s = buf;
	int used = 0, count = 0, i;
	size_t len;

	for (len = 0; len <= CURVE_WIRE && buf[len] && buf[len] != '\n'; len++)
		;
	if (!len || len > CURVE_WIRE || (buf[len] && buf[len+1]))
		return -EINVAL;
	for (;;) {
		struct curve_row *r = dst->row + used;
		u16 n;
		bool legacy;

		if (count >= CURVE_TABLES || curve_num(&s, &n) ||
		    !n || n > PUC_MAXROWS || used + n > CURVE_ROWS)
			return -EINVAL;
		for (i = 0; i < n; i++) {
			struct curve_row *a = &r[i];

			if (*s++ != ',' || curve_num(&s, &a->vbus) ||
			    *s++ != ',' || curve_num(&s, &a->mv) ||
			    *s++ != ',' || curve_num(&s, &a->ma) ||
			    *s++ != ',' || curve_num(&s, &a->end) ||
			    *s++ != ',' || curve_num(&s, &a->seconds) ||
			    *s++ != ',' || curve_num(&s, &a->want))
				return -EINVAL;
			if (a->vbus < 5000 || a->vbus > 22000 ||
			    a->mv < 3800 || a->mv > 4700 || a->end != (i == n - 1) ||
			    a->ma < 500 || a->ma > 13700 || a->ma % 50 ||
			    a->want < 500 || a->want % 50 ||
			    (i && (a->ma > r[i-1].ma || a->want > r[i-1].want)))
				return -EINVAL;
		}
		legacy = curve_legacy(r, n);
		for (i = 0; i < n; i++) {
			u16 max_ma = r[i].ma;

			if (legacy && i < 13)
				max_ma = i == 12 ? 6400 : i == 11 ? 8500 : 10900;
			if (r[i].want > max_ma)
				return -EINVAL;
		}
		dst->tables[count].first = used;
		dst->tables[count++].n = n;
		used += n;
		if (*s != ';')
			break;
		s++;
	}
	if (s != buf + len)
		return -EINVAL;
	dst->count = count;
	memcpy(dst->wire, buf, len);
	dst->wire[len] = 0;
	return 0;
}

/* Compare all five driver fields. Account for our own voltage writes
 * (ladder modes 1 and 2), but never accept an unrelated changed voltage. */
static bool curve_row_ok(unsigned long addr, const struct curve_row *r, u32 expected)
{
	u32 row[5];
	struct puc_save *v;

	puc_rd(row, (const void *)addr, PUC_ROW_SZ);
	if (row[0] != r->vbus || row[2] != expected ||
	    row[3] != r->end || row[4] != r->seconds)
		return false;
	v = puc_find_saved_locked(addr + PUC_ROW_VBAT);
	if (v)
		return row[1] == v->patched && v->orig == r->mv;
	return row[1] == r->mv;
}

static void curve_skip_restore(void)
{
	if (curve_restore_skips < 0x7fffffff)
		curve_restore_skips++;
}

static void curve_restore_locked(bool trusted)
{
	struct curve_bank *b = &curve_banks[curve_slot];
	int i;

	if (curve_match < 0)
		return;
	if (!trusted && curve_changed)
		curve_skip_restore();
	if (trusted && curve_changed) {
		const struct curve_table *t = &b->tables[curve_match];
		for (i = 0; i < t->n; i++) {
			unsigned long a = curve_rows + i * PUC_ROW_SZ;
			const struct curve_row *r = &b->row[t->first + i];

			if (!(curve_changed & (1u << i)))
				continue;
			if (curve_row_ok(a, r, r->want))
				WRITE_ONCE(*(u32 *)(a + PUC_ROW_IBUS), (u32)r->ma);
			else
				curve_skip_restore();
		}
	}
	curve_match = curve_level = -1;
	curve_rows = curve_changed = 0;
}

static void curve_clear_match(unsigned long rows, u32 n)
{
	unsigned long flags;

	if (!READ_ONCE(curve_on))
		return;
	puc_lock(&flags);
	if (curve_match >= 0)
		curve_restore_locked(curve_rows == rows &&
			curve_banks[curve_slot].tables[curve_match].n == n);
	puc_unlock(flags);
}

static int curve_commit(int next)
{
	unsigned long flags;

	puc_lock(&flags);
	curve_restore_locked(true);
	if (next >= 0 && !curve_ready()) {
		WRITE_ONCE(curve_on, false);
		puc_unlock(flags);
		return -ENODEV;
	}
	if (next >= 0)
		curve_slot = next;
	WRITE_ONCE(curve_on, next >= 0);
	puc_unlock(flags);
	return 0;
}

static void curve_update(unsigned long puc, unsigned long desc, unsigned long rows, u32 n)
{
	unsigned long flags;
	const struct curve_bank *b;
	int id, found = -1;
	u32 i, level;

	puc_lock(&flags);
	if (!READ_ONCE(curve_on))
		goto out;
	b = &curve_banks[curve_slot];
	if (atomic_read(&puc_poisoned) ||
	    puc_rd_u64((const void *)(puc + g_desc_off)) != desc ||
	    puc_rd_u64((const void *)desc) != rows ||
	    puc_rd_u32((const void *)(desc + 8)) != n ||
	    (curve_match >= 0 && curve_rows == rows && b->tables[curve_match].n != n)) {
		curve_restore_locked(false);
		goto out;
	}
	level = puc_rd_u32((const void *)(puc + g_desc_off + 8));
	if (level >= n)
		goto clear;
	if (curve_match >= 0 && curve_rows != rows)
		curve_restore_locked(true);
	if (!curve_ready())
		goto clear;
	for (id = 0; id < b->count; id++) {
		const struct curve_table *t = &b->tables[id];
		const struct curve_row *r = b->row + t->first;

		if (t->n != n || (curve_match >= 0 && curve_match != id))
			continue;
		for (i = 0; i < n; i++)
			if (!curve_row_ok(rows + i * PUC_ROW_SZ, &r[i],
					  curve_match == id ? r[i].want : r[i].ma))
				break;
		if (i != n)
			continue;
		if (found >= 0)
			goto clear;
		found = id;
	}
	if (found < 0)
		goto clear;
	if (curve_match < 0) {
		const struct curve_row *r = &b->row[b->tables[found].first];

		curve_match = found;
		curve_rows = rows;
		for (i = 0; i < n; i++) {
			unsigned long a = rows + i * PUC_ROW_SZ + PUC_ROW_IBUS;

			if (r[i].ma == r[i].want)
				continue;
			WRITE_ONCE(*(u32 *)a, (u32)r[i].want);
			curve_changed |= 1u << i;
		}
	}
	curve_level = level;
	goto out;
clear:
	curve_restore_locked(true);
out:
	puc_unlock(flags);
}

static int curve_set(const char *s, const struct kernel_param *kp)
{
	int next = 1 - curve_slot;

	if (!s)
		return -EINVAL;
	if (*s == '0' && (!s[1] || (s[1] == '\n' && !s[2]))) {
		curve_commit(-1);
		return 0;
	}
	if (!curve_ready())
		return -ENODEV;
	if (curve_parse(s, &curve_banks[next]))
		return -EINVAL;
	return curve_commit(next);
}

static int curve_get(char *buf, const struct kernel_param *kp)
{
	const char *s = curve_on ? curve_banks[curve_slot].wire : "0";
	int n = 0;

	while (s[n] && n < CURVE_WIRE) {
		buf[n] = s[n];
		n++;
	}
	buf[n++] = '\n';
	return n;
}

static int curve_stat_get(char *buf, const struct kernel_param *kp)
{
	int n = 0, size = 0, level, ma = 0, skip, id, ready;
	unsigned long flags;

	puc_lock(&flags);
	id = curve_match;
	level = curve_level;
	skip = curve_restore_skips;
	ready = curve_ready();
	if (id >= 0) {
		const struct curve_bank *b = &curve_banks[curve_slot];
		const struct curve_table *t = &b->tables[id];
		size = t->n;
		ma = b->row[t->first + level].want;
	}
	puc_unlock(flags);
	n += int_str(buf + n, size);
	buf[n++] = ' ';
	n += int_str(buf + n, level);
	buf[n++] = ' ';
	n += int_str(buf + n, ma);
	buf[n++] = ' ';
	n += int_str(buf + n, skip);
	buf[n++] = ' ';
	n += int_str(buf + n, id);
	buf[n++] = ' ';
	n += int_str(buf + n, ready);
	buf[n++] = '\n';
	return n;
}

static const struct kernel_param_ops curve_ops = { .set = curve_set, .get = curve_get };
module_param_cb(ufcs_curve, &curve_ops, NULL, 0600);
MODULE_PARM_DESC(ufcs_curve, "0 restores IBUS; complete factory rows with independently set currents");
static const struct kernel_param_ops curve_stat_ops = { .get = curve_stat_get };
module_param_cb(ufcs_curve_stat, &curve_stat_ops, NULL, 0444);
MODULE_PARM_DESC(ufcs_curve_stat, "rows level mA restore_skips table_index layout_ready");
