// Device-local UFCS profiles. Only display strings derived from checked numbers.
(function () {
  "use strict";

  const temps = ["常温偏高", "常温偏低"];
  let tables = [], factory = [], groups = [];
  let schema = "", meta = "";
  const invalid = () => new Error("设备曲线数据不完整，请重新读取");

  function decodeTables(raw) {
    if (!raw || raw.length > 8192 || /[^0-9,:;-]/.test(raw)) throw invalid();
    const items = [], stock = [], ranges = [];
    for (const entry of raw.split(";")) {
      const [tag,...fields] = entry.split(":");
      if (!fields.length || fields.length > 32 || items.length >= 12) throw invalid();
      const labels = tag.split(",").map(label => {
        if (!/^\d{1,3}-\d{1,3}-[01]$/.test(label)) throw invalid();
        const [lo,hi,zone] = label.split("-").map(Number);
        if (lo >= hi || hi > 100) throw invalid();
        const name=lo + "–" + hi + "%";
        let group=ranges.find(g => g.name === name);
        if (!group) {
          group={name,lo,choices:[]};
          ranges.push(group);
        }
        if (group.choices.some(c => c.zone === zone)) throw invalid();
        group.choices.push({zone,id:items.length});
        return name + " · " + temps[zone];
      });
      const offset=stock.length;
      let prev=13700;
      const rows=fields.map(value => {
        if (!/^\d{4,5},\d{4},\d{3,5},\d{1,5},\d{3,5}$/.test(value)) throw invalid();
        const [vbus,mv,ma,seconds,max]=value.split(",").map(Number);
        if (vbus<5000 || vbus>22000 || mv<3800 || mv>4700 || seconds>65535 ||
            ma<500 || ma>prev || ma%50 || max<ma || max>13700 || max%50) throw invalid();
        prev=ma;
        stock.push(String(ma));
        return {vbus,mv,ma,seconds,max};
      });
      items.push({size:rows.length,rows,offset,title:labels.join(" / ")});
    }
    if (stock.length>128 || ranges.length>12) throw invalid();
    ranges.sort((a,b)=>a.lo-b.lo);
    for (const g of ranges) g.choices.sort((a,b)=>a.zone-b.zone);
    return {items,stock,ranges};
  }

  function issue(values, table, i) {
    const pos = table.offset + i;
    const value = values[pos];
    const max = table.rows[i].max;
    if (!/^[1-9]\d{2,4}$/.test(value) || +value < 500 || +value > max)
      return "请输入 500–" + max + " mA 的整数";
    if (+value % 50) return "请填 50 mA 的整数倍";
    if (i && +value > +values[pos-1]) return "电流不能高于前档";
    return "";
  }

  function firstError(values, profiles = tables) {
    for (let index = 0; index < profiles.length; ++index) {
      const table = profiles[index];
      for (let i = 0; i < table.size; ++i) {
        const reason = issue(values, table, i);
        if (reason) return { index, i, reason };
      }
    }
    return null;
  }

  function decode(kv, profiles = tables, stock = factory) {
    if (!/^[a-f0-9]{16}$/.test(kv.CURVE_SCHEMA) || !/^[a-f0-9]{16}$/.test(kv.CURVE_REV)) throw invalid();
    const values = String(kv.CURVE_DATA || "").split(",");
    if (values.length !== stock.length || firstError(values,profiles) ||
        !["0","1"].includes(kv.CURVE_ENABLED) || !["0","1"].includes(kv.CURVE_VALID))
      throw new Error("曲线读取不完整，请重新读取");
    return { enabled: kv.CURVE_ENABLED === "1", valid: kv.CURVE_VALID === "1", values, revision:kv.CURVE_REV, schema:kv.CURVE_SCHEMA, meta:kv.CURVE_META };
  }

  function layoutStatus(d) {
    const p = String(d.PUC_STAT || "").trim().split(/\s+/);
    if (d.HOOK_LOADED === "0") return ["内核模块未加载",true];
    if (p[3] === "1") return ["回调校验失败，内核已停写",true];
    if (d.HOOK_LOADED==="1" && d.CURVE_READY==="0" && p[2]==="1")
      return ["当前内核未通过电流表布局校验，或需重启加载曲线版",true];
    if (p[2] === "0") return ["曲线回调未注册",true];
    if (p[2] === "1" && p[3] === "0" && /^\d+$/.test(p[5]) && +p[5] > 0) {
      const mode = p[4] === "1" ? "自动识别" : p[4] === "2" ? "手动指定" : "已识别";
      return ["驱动布局" + mode + " · 0x" + (+p[5]).toString(16),false];
    }
    return ["",false];
  }

  function matched(d) {
    if (layoutStatus(d)[1] || +d.CURVE_SKIPS>0) return -1;
    if (d.CURVE_ACTIVE !== "1" || d.CURVE_READY !== "1" || d.CURVE_VALID !== "1" ||
        d.CURVE_SYNC !== "1" || d.MOD_DISABLED === "1" ||
        d.CURVE_ENABLED !== "1" || d.CHARGE_TYPE !== "15" || d.WIRED_ONLINE !== "1") return -1;
    if (!/^\d+$/.test(d.CURVE_INDEX) || !/^\d+$/.test(d.CURVE_LEVEL)) return -1;
    const id=Number(d.CURVE_INDEX), t=tables[id];
    return t && String(t.size)===d.CURVE_ROWS && Number(d.CURVE_LEVEL)<t.size &&
      /^\d+$/.test(d.CURVE_MA) && +d.CURVE_MA>=500 && +d.CURVE_MA<=t.rows[+d.CURVE_LEVEL].max &&
      +d.CURVE_MA%50===0 ? id : -1;
  }

  function describe(d) {
    if (+d.CURVE_SKIPS > 0) return ["恢复有跳过","本次内核加载后有 " + d.CURVE_SKIPS + " 次恢复跳过，请检查原表","warn"];
    if (!["0","1"].includes(d.CURVE_ENABLED)) return ["状态未知","等待设备数据","offline"];
    if (d.CURVE_VALID !== "1") return ["配置待核对","请重新读取设备曲线","warn"];
    if (d.CURVE_ENABLED !== "1") return d.CURVE_ACTIVE === "1"
      ? ["已关闭","等待内核释放","warn"] : ["已关闭","使用原控制逻辑","offline"];
    if (d.MOD_DISABLED === "1") return ["已配置","模块处于禁用状态","warn"];
    if (layoutStatus(d)[1]) return ["未生效","曲线尚未接管","warn"];
    if (d.CURVE_READY !== "1") return ["已配置","内核曲线接口未就绪","warn"];
    if (d.WIRED_ONLINE !== "1" || d.CHARGE_TYPE !== "15")
      return ["已配置", "等待 UFCS 接电", "offline"];
    if (d.CURVE_ACTIVE !== "1") {
      if (d.HT_HOLD === "1" || d.CTL_PHASE === "high_temp") return ["暂停","高温保护","warn"];
      if (d.CTL_PHASE === "failsafe") return ["暂停","过压保护","warn"];
      if (d.PLC_BYPASS === "1") return ["暂停","系统旁路供电","offline"];
      if (d.CURVE_DRY_RUN === "1") return ["试运行","不会写入内核","warn"];
      if (d.ZW_PID === "0") return ["已配置","等待控制器启动","offline"];
      return ["已配置","等待内核加载曲线","warn"];
    }
    if (d.CURVE_SYNC !== "1") return ["待同步","内核曲线尚未与设置一致","warn"];
    if (!tables.length && +d.CURVE_ROWS>0) return ["已加载","进入调参读取匹配表",""];
    const index = matched(d);
    if (index < 0) return ["已加载","尚未匹配常温表",""];
    let info = tables[index].size + " 档表 · 最近档位 " + d.CURVE_LEVEL;
    if (+d.CURVE_MA > 0) info += " · 目标 " + d.CURVE_MA + " mA";
    if (+d.CURVE_LIMIT > 0 && +d.CURVE_LIMIT < +d.CURVE_MA) info += " · 限流 " + d.CURVE_LIMIT + " mA";
    else if (d.CURVE_FORCE === "1") info += " · 控制器接管中";
    return ["已匹配",info,"ok"];
  }

  function makeStep(values, scale) {
    const width = 258 / values.length;
    const y = ma => (80 - 70 * Number(ma) / scale).toFixed(2);
    let path = "M 34 " + y(values[0]);
    values.forEach((v,i) => {
      if (i) path += " V " + y(v);
      path += " H " + (34 + (i + 1) * width).toFixed(2);
    });
    return path;
  }

  window.createCurveEditor = function (api) {
    const el = id => document.getElementById("curve" + id);
    const inputs = [];
    let saved = null, draft = [], index = 0, live = {}, groupIndex=0, zoneIndex=0;
    let busy = false, expanded = false, error = null, inspected = false, stale = false;

    function notify(message) {
      el("Message").textContent = message;
      el("Message").hidden = !message;
    }

    function isDirty() {
      return saved && draft.some((v,i) => v !== saved.values[i]);
    }

    function describeLive() {
      const [title, detail, style] = describe(live);
      el("Pill").textContent = title;
      el("Pill").className = "mini-tag " + ({ok:"green",warn:"amber",offline:"gray"}[style] || "blue");
      el("Live").textContent = detail;
      const [layout,blocked] = layoutStatus(live);
      el("Layout").textContent = layout;
      el("Layout").hidden = !layout;
      el("Layout").classList.toggle("changed",blocked);
      const match = matched(live);
      el("Match").hidden = match < 0 || match === index;
      inputs.forEach((input,i) => input.closest("tr").classList.toggle("current", match === index && i === +live.CURVE_LEVEL));
    }

    function invalidate(message) {
      stale = true;
      live = {};
      controls();
      describeLive();
      notify(message);
      return new Error(message);
    }

    function status(data) {
      if (stale) return;
      if (!busy && saved && data.CURVE_REV && data.CURVE_REV !== saved.revision) {
        invalidate("配置已在别处更新，请重新读取后再操作。");
        return;
      }
      live = data;
      describeLive();
    }

    function option(id,title,choose) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = title;
      button.addEventListener("click", choose);
      el(id).appendChild(button);
    }

    function draw() {
      const t = tables[index];
      const values = draft.slice(t.offset, t.offset+t.size);
      const max = t.rows[0].ma;
      const reference = makeStep(t.rows.map(row => row.ma), max);
      const valid = !values.some((v,i) => issue(draft, t, i));
      const preview = valid ? makeStep(values, max) : "";
      // Only computed numeric coordinates enter the SVG. Never insert input strings.
      el("Plot").innerHTML =
        '<path class="grid" d="M34 10H292 M34 45H292 M34 80H292"/>' +
        '<text x="0" y="13">' + max/1000 + ' A</text><text x="0" y="83">0</text>' +
        '<text x="34" y="96">0</text><text x="292" y="96" text-anchor="end">' + (t.size-1) + '</text>' +
        '<path class="baseline" d="' + reference + '"/>' +
        (preview ? '<path class="preview" d="' + preview + '"/>' : '');
      el("Legend").textContent = !valid ? "请修正输入" : preview === reference ? "与原厂重合" : "自定义";
    }

    function controls() {
      el("Reload").disabled=busy;
      el("Expand").disabled=busy;
      el("Expand").textContent=saved ? (expanded ? "收起编辑器" : "编辑曲线") : "重新读取";
      el("Fields").disabled=busy || !saved;
      el("Switch").disabled=busy || !saved;
      if (!saved) {
        el("Switch").classList.toggle("on",false);
        el("Switch").setAttribute("aria-checked","false");
        el("Editor").hidden=true;
        el("DraftInfo").textContent=busy ? "正在读取设备曲线…" : "等待设备曲线";
        return;
      }
      const t = tables[index];
      const changes = saved ? draft.reduce((sum,v,i) => sum+(v !== saved.values[i]),0) : 0;
      const edited = draft.filter((v,i) => v !== factory[i]).length;
      const enabled = !!saved && saved.enabled;
      error = firstError(draft);
      el("Fields").disabled = busy || !saved;
      el("Switch").disabled = busy || stale || (!enabled && !saved.valid);
      el("Switch").classList.toggle("on", enabled);
      el("Switch").setAttribute("aria-checked", String(enabled));
      el("Reload").disabled = busy;
      el("Expand").textContent = expanded ? "收起编辑器" : "编辑曲线";
      el("Expand").setAttribute("aria-expanded",String(expanded));
      el("Editor").hidden = !expanded;
      el("DraftInfo").textContent = busy ? "正在同步曲线…" : changes ? changes + " 档未保存" :
        edited ? "已定制 " + edited + " 档" : tables.length + " 张常温表 · " + factory.length + " 档";
      el("DraftInfo").classList.toggle("changed", changes > 0);
      el("Issue").hidden = !error;
      el("Issue").textContent = error ? tables[error.index].title + " · 第 " + error.i + " 档，" + error.reason + " ›" : "";
      el("Reset").disabled = !t.rows.some((row,i) => draft[t.offset+i] !== String(row.ma));
      el("ResetAll").disabled = !edited;
      el("Discard").disabled = !changes;
      el("Save").disabled = busy || stale || !!error || (!changes && saved.valid);
      el("Save").textContent = saved && !saved.valid ? "修复并保存" : "保存曲线";
      inputs.forEach((input,i) => {
        const reason = issue(draft, t, i);
        input.setAttribute("aria-invalid",String(!!reason));
        input.classList.toggle("changed", draft[t.offset+i] !== factory[t.offset+i]);
        input.title = reason || "500–" + t.rows[i].max + " mA";
      });
      for (const [i,button] of Array.from(el("Soc").children).entries()) {
        button.setAttribute("aria-pressed",String(i === groupIndex));
        button.classList.toggle("edited", groups[i].choices.some(c => tableChanged(c.id)));
      }
      for (const [i,button] of Array.from(el("Temp").children).entries()) {
        const {id,zone}=groups[groupIndex].choices[i];
        button.setAttribute("aria-pressed",String(zone === zoneIndex));
        button.classList.toggle("edited",tableChanged(id));
      }
    }

    function tableChanged(id) {
      const t = tables[id];
      return saved && t.rows.some((r,i) => draft[t.offset+i] !== saved.values[t.offset+i]);
    }

    function show(id) {
      index = id;
      const t = tables[id];
      el("Label").textContent = t.title;
      el("From").value = "0";
      el("To").value = String(t.size - 1);
      el("FillMa").value = "";
      el("Batch").open = false;
      el("Limit").textContent = t.rows.some(r=>r.max>r.ma)
        ? "0–10 档上限 10900 mA，11 档 8500 mA，12 档 6400 mA。后续各档不超过原厂值。"
        : "本表各档上限为对应的原厂值。";
      const body = el("Rows");
      body.textContent = "";
      inputs.length = 0;
      for (const [i,row] of t.rows.entries()) {
        const tr = body.insertRow();
        for (const v of [i,row.mv,row.seconds,row.ma]) tr.insertCell().textContent = v;
        const input = document.createElement("input");
        input.type = "text";
        input.inputMode = "numeric";
        input.autocomplete = "off";
        input.setAttribute("aria-label","第 " + i + " 档，500 至 " + row.max + " 毫安");
        input.setAttribute("aria-describedby","curveHelp curveIssue");
        input.value = draft[t.offset+i];
        input.addEventListener("input", () => {
          draft[t.offset+i] = input.value.trim();
          controls();
          draw();
        });
        tr.insertCell().appendChild(input);
        inputs.push(input);
      }
      body.parentElement.parentElement.scrollTop = 0;
      describeLive();
      controls();
      draw();
    }

    function fill() {
      const t = tables[index];
      const from = el("From").value.trim(), to = el("To").value.trim(), ma = el("FillMa").value.trim();
      if (!/^\d{1,2}$/.test(from) || !/^\d{1,2}$/.test(to) || +to >= t.size || +from > +to)
        return api.toast("请输入从小到大的档位范围，0–" + (t.size-1));
      const next = draft.slice();
      next.fill(ma, t.offset + Number(from), t.offset + Number(to) + 1);
      for (let i = +from; i <= +to; ++i) {
        const reason = issue(next, t, i);
        if (reason) return api.toast("第 " + i + " 档，" + reason);
      }
      if (+to + 1 < t.size && +next[t.offset + (+to) + 1] > +ma)
        return api.toast("下一档的电流更高，请一并调整");
      draft = next;
      for (let i = +from; i <= +to; ++i) inputs[i].value = ma;
      controls();
      draw();
      api.toast("已填入第 " + from + "–" + to + " 档，请检查后保存");
    }

    function selectGroup(id, zone) {
      groupIndex = id;
      const g = groups[id];
      const choice = g.choices.find(c => c.zone === zone) || g.choices[0];
      zoneIndex = choice.zone;
      el("Temp").textContent = "";
      for (const c of g.choices)
        option("Temp", temps[c.zone] + " · " + tables[c.id].size + " 档", () => selectGroup(id,c.zone));
      show(choice.id);
    }

    function navigate(id) {
      const at = groups.findIndex(g=>g.choices.some(c=>c.id===id));
      if (at < 0) return;
      selectGroup(at,groups[at].choices.find(c=>c.id===id).zone);
    }

    async function load(force) {
      if (busy || (!force && isDirty())) return;
      busy = true;
      controls();
      try {
        const kv=await api.read();
        const next=decodeTables(kv.CURVE_META);
        const result=decode(kv,next.items,next.stock);
        const changed=!!schema && schema!==kv.CURVE_SCHEMA;
        tables=next.items;
        factory=next.stock;
        groups=next.ranges;
        schema=kv.CURVE_SCHEMA;
        meta=kv.CURVE_META;
        saved=result;
        stale=false;
        draft=saved.values.slice();
        el("Soc").textContent="";
        groups.forEach((g,i)=>option("Soc",g.name,()=>selectGroup(i,zoneIndex)));
        if(changed || index>=tables.length) index=0;
        if(!inspected && matched(live)>=0) index=matched(live);
        notify(saved.valid ? "" : "设备曲线已变化或原配置无效。旧数据仍保留，请核对原厂值后再保存。");
        navigate(index);
      } catch (e) {
        saved=null;
        live={};
        describeLive();
        notify(e.message);
      } finally {
        busy=false;
        controls();
      }
    }

    function commit(toggle) {
      if (busy || stale || !saved || (!toggle && error)) return;
      // Toggle saved settings only. A half-edited row must never block switching off.
      const desired = toggle ? !saved.enabled : saved.enabled;
      const values = (toggle ? saved.values : draft).slice();
      busy = true;
      controls();
      api.enqueue(async () => {
        try {
          const latest = decode(await api.read());
          if (latest.schema !== schema || latest.meta !== meta || latest.revision !== saved.revision ||
              latest.enabled !== saved.enabled || latest.valid !== saved.valid ||
              latest.values.join() !== saved.values.join()) {
            throw invalidate("配置已在别处更新，请先重新读取");
          }
          const result = decode(await api.write(desired,values.join(),schema,saved.revision));
          if (result.schema!==schema || result.meta!==meta || !result.valid || result.enabled !== desired || result.values.join() !== values.join()) {
            throw invalidate("保存回读与提交不一致，请重新读取");
          }
          saved = result;
          if (!toggle) draft = result.values.slice();
          notify("");
          api.toast(toggle ? (desired ? "已开启保存的曲线" : "已关闭，保留曲线") :
            desired ? "曲线已保存，等待内核同步" : "曲线已保存，开关仍关闭");
        } catch (e) {
          notify(e.message);
          api.toast(e.message);
        } finally {
          await api.refresh().catch(() => {});
          busy = false;
          controls();
        }
      });
    }

    el("Expand").onclick = () => {
      if(!saved) { load(true); return; }
      expanded = !expanded;
      if (expanded) inspected=true;
      controls();
    };
    el("Reload").onclick = () => {
      if (isDirty()) api.confirm("重新读取曲线", "将放弃所有未保存的曲线修改。", () => load(true));
      else load();
    };
    el("Switch").onclick = () => {
      if (saved && !saved.enabled && isDirty())
        api.confirm("使用已保存的曲线", "未保存的电流仍保留在编辑器中。开启后只使用上次保存的值。", () => commit(true));
      else commit(true);
    };
    el("Fill").onclick = fill;
    el("Save").onclick = () => commit(false);
    el("Issue").onclick = () => {
      if (!error) return;
      const {index:id, i} = error;
      if (id !== index) navigate(id);
      inputs[i].focus();
    };
    el("Match").onclick = () => { if (matched(live) >= 0) navigate(matched(live)); };
    el("Discard").onclick = () => api.confirm("撤销曲线修改", "所有表将恢复至上次保存的值。", () => {
      draft = saved.values.slice();
      show(index);
    });
    el("Reset").onclick = () => api.confirm("本表恢复原厂", tables[index].title + " 的草稿将恢复为原厂电流，开关状态不变。", () => {
      const t = tables[index];
      draft.splice(t.offset,t.size,...factory.slice(t.offset,t.offset+t.size));
      show(index);
    });
    el("ResetAll").onclick = () => api.confirm("全部恢复原厂", "所有表的草稿将恢复为原厂电流，开关状态不变。", () => {
      draft = factory.slice();
      show(index);
    });
    window.addEventListener("beforeunload", e => {
      if (isDirty()) {
        e.preventDefault();
        e.returnValue = "";
      }
    });
    controls();
    return {load,status};
  };
})();
