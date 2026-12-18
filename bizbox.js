/* 더존 비즈박스 알파(그룹웨어)에서 종결된 지출결의서를 읽는다 (Playwright 로 경영기획실 계정 로그인)
   - 목록: 전자결재 → 전체결재문서, POST /eap/ea/doc/EaTotalDoc.do (JSON {list, totalCount})
            양식 p_form_nm='지출결의서(계좌이체)', 상태 p_doc_sts=''(전체: 결재 중·종결·반려 모두), 기간 p_fr_dt~p_to_dt. 500건씩 3쪽까지 읽는다
   - 상세: /eap/ea/docpop/EAAppDocViewPop.do?doc_id=&form_id= 화면을 열어 금액을 읽는다
            양식마다 표 모양이 달라 라벨 대신 "실지급액 + 원천세 = 총액"이 되고 원천세 비율이 8.8%(기타소득) 또는 3.3%(사업소득)인 숫자 묶음을 찾는다
            (2026-11-13 실제 문서 101건으로 검증: 70건 금액 읽음, 나머지는 금액이 첨부파일에만 있어 0으로 보냄 → 웹앱이 보류)
   설정(config.json → source): { type:"bizbox", url, days, formFilter, titleFilter, stateFile }
   로그인은 프로그램이 하지 않는다. 처음 한 번 `node dozone-sync.js --headed`(연동 시험.bat)로 띄운 브라우저에서 담당자가 직접 로그인하면 그 상태가 stateFile 에 저장되고, 이후 실행은 그것을 재사용한다. 만료되면 같은 방법으로 다시 로그인한다. */
const fs = require('fs'), path = require('path');
const txt = v => String(v == null ? '' : v).trim();
const dateStr = v => { const m = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})/.exec(txt(v)); return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : ''; };
const ymd = d => d.toISOString().slice(0, 10);

/* 문서 화면에서 금액·시행일자 읽기 (브라우저 안에서 실행). 세 단계로 찾는다:
   A) 한 줄에 숫자 셀 셋이 "실지급액 + 원천징수액 = 총지급액"인 줄 (팀 양식 "기타소득 실지급액/원천징수액/원천징수전 총금액", "세후 금액/기타소득세/세전 금액", "공급가액/세액/합계금액"에 원천세를 적은 양식 모두).
      원천징수가 0원인 문서(소액이라 세금이 없는 활동비 등)도 이 줄로 읽는다. 앞 줄(머리글)에 원천징수·소득세·세전·세후·실지급 같은 말이 있거나 비율이 8.8%·3.3%·22% 일 때만 채택해 예산(공급가액/부가세/합계) 줄과 섞이지 않게 한다.
   B) 화면의 숫자들 가운데 총액·원천징수·실지급 세 수의 비율 관계로 찾기 (값이 한 줄에 모여 있지 않은 양식).
   C) 계좌이체 표의 이체금액 합(=실지급액). 셀 안의 "(기타소득세 277,200)" 같은 표기가 있으면 더해 총액을 만든다. 겹친 표의 같은 줄은 한 번만 센다. 문서에 기타소득·사업소득·원천징수 같은 말이 있는 문서에만(일반 구매·공과금 이체 문서는 금액 0 → 보류).
   결과 how: 'row' | 'row4' | 'ratio' | 'transfer' | '' (못 읽음) */
function extractInPage() {
  const norm = s => String(s || '').replace(/\s+/g, '');
  const numOf = t => { const m = /^\(?([\d,]+)\)?(원)?$/.exec(norm(t)); return m ? Number(m[1].replace(/,/g, '')) : NaN; };
  const tds = Array.from(document.querySelectorAll('td,th')).filter(x => norm(x.textContent).length < 60);
  const after = re => { const c = tds.find(x => re.test(norm(x.textContent)) && norm(x.textContent).length < 30); return c && c.nextElementSibling ? c.nextElementSibling.textContent.trim() : ''; };
  const execDate = after(/^시행일자$/);
  const WH = /원천징수|소득세|세전|세후|실지급/; const RATIO = r => (r >= 0.0868 && r <= 0.0882) || (r >= 0.0324 && r <= 0.0332) || (r >= 0.2195 && r <= 0.2205);
  let A = null;
  Array.from(document.querySelectorAll('tr')).forEach(tr => {
    const cells = Array.from(tr.children); const vals = cells.map(c => numOf(c.textContent)).filter(v => !isNaN(v));
    if (vals.length !== 3 || !(vals[2] > 0) || vals[0] + vals[1] !== vals[2]) return;
    const prev = tr.previousElementSibling; const labels = norm((prev ? prev.textContent : '') + cells.filter(c => isNaN(numOf(c.textContent))).map(c => c.textContent).join(''));
    const okLabel = WH.test(labels); const okRatio = RATIO(vals[1] / vals[2]); if (!(okLabel || okRatio)) return;
    const score = (okLabel ? 2 : 0) + (okRatio ? 1 : 0);
    if (!A || score > A.score || (score === A.score && vals[2] > A.c)) A = { a: vals[0], b: vals[1], c: vals[2], score };
  });
  if (A) return { gross: A.c, net: A.a, wh: A.b, execDate, how: 'row' };
  /* A2) 소득세·지방소득세를 따로 적은 표 (2026-12-07): "지급액 | 소득세 | 지방소득세 | 실지급액" 처럼 한 줄에 숫자가 4~5개이고, 가장 큰 수 = 나머지 합인 줄.
     순번(1, 2…)처럼 100 미만의 수는 뺀다. 표 머리글에 원천징수·소득세·실지급 같은 말이 있는 표만(예산 표와 섞이지 않게).
     과세최저한으로 세금이 0원인 사람이 섞이면 전체 비율이 8.8% 가 아니어서 B 로도 못 읽던 문서들이다.
     한 표에서 여러 줄이 맞으면: 나머지 줄의 합과 같은 줄(합계 줄)을 쓰고, 합계 줄이 없으면 모두 더한다(한 사람 금액만 보내지 않게) */
  let A2 = null;
  Array.from(document.querySelectorAll('table')).forEach(tb => {
    const trs = Array.from(tb.rows || []).filter(tr => tr.closest('table') === tb);
    if (!WH.test(norm(trs.map(tr => Array.from(tr.cells).filter(c => isNaN(numOf(c.textContent))).map(c => c.textContent).join('')).join('')))) return;
    const q = [];
    trs.forEach(tr => {
      const vals = Array.from(tr.cells).map(c => numOf(c.textContent)).filter(v => !isNaN(v) && !(v > 0 && v < 100));
      if (vals.length < 4 || vals.length > 5) return;
      const c = Math.max.apply(null, vals); if (!(c > 0)) return;
      const rest = vals.slice(); rest.splice(rest.indexOf(c), 1);
      if (rest.reduce((s, v) => s + v, 0) !== c) return;
      const a = Math.max.apply(null, rest); q.push({ a, b: c - a, c });
    });
    if (!q.length) return;
    let r = q.find(x => q.filter(y => y !== x).reduce((s, y) => s + y.c, 0) === x.c && q.length > 1);
    if (!r) r = q.length === 1 ? q[0] : q.reduce((s, x) => ({ a: s.a + x.a, b: s.b + x.b, c: s.c + x.c }), { a: 0, b: 0, c: 0 });
    if (!A2 || r.c > A2.c) A2 = r;
  });
  if (A2) return { gross: A2.c, net: A2.a, wh: A2.b, execDate, how: 'row4' };
  const leaf = Array.from(document.querySelectorAll('td,th,span,div,p')).filter(x => x.children.length === 0 && norm(x.textContent).length < 40);
  const nums = [...new Set(leaf.map(x => numOf(x.textContent)).filter(v => v >= 1000))];
  let best = null;
  nums.forEach(c => nums.forEach(b => { if (b >= c) return; const a = c - b; if (!nums.includes(a)) return; if (RATIO(b / c)) { if (!best || c > best.c) best = { a, b, c }; } }));
  if (best) return { gross: best.c, net: best.a, wh: best.b, execDate, how: 'ratio' };
  let net = 0, wh = 0; const seen = new Set();
  Array.from(document.querySelectorAll('table')).forEach(tb => {
    const trs = Array.from(tb.querySelectorAll('tr')); const hi = trs.findIndex(tr => Array.from(tr.children).some(c => /^이체금액$/.test(norm(c.textContent)))); if (hi < 0) return;
    const col = Array.from(trs[hi].children).findIndex(c => /^이체금액$/.test(norm(c.textContent)));
    trs.slice(hi + 1).forEach(tr => { if (seen.has(tr)) return; seen.add(tr); const c = tr.children[col]; if (!c) return; const t = c.textContent; const m = /([\d,]{4,})/.exec(t); if (!m) return; net += Number(m[1].replace(/,/g, '')); const w = /(원천징수|소득세|세금)[^\d]*([\d,]{3,})/.exec(t); if (w) wh += Number(w[2].replace(/,/g, '')); });
  });
  /* 이체금액 합은 문서에 기타소득·사업소득·원천징수 같은 말이 있을 때만 쓴다: 물품 구매·공과금 같은 일반 이체 문서까지 금액 있는 문서로 보내면 사업명·금액이 우연히 맞는 요청에 잘못 적힐 수 있다 */
  if (net > 0 && /기타소득|사업소득|원천징수|원천세/.test(norm(document.body.innerText))) return { gross: net + wh, net, wh, execDate, how: 'transfer' };
  return { gross: 0, net: 0, wh: 0, execDate, how: '' };
}

/* 금액 진단(2026-12-07): 소득 문서(제목에 기타소득·강사비·인건비 등)인데 금액을 못 읽은 문서의 표 모양을 남긴다. 원인을 노트북 없이 보기 위함.
   개인정보는 남기지 않는다: 숫자(금액)와 정해진 머리글 말(금액·소득세·실지급·합계 등)만 그대로 두고, 이름·은행·계좌·주민번호 같은 나머지 글자는 모두 · 나 # 로 바꾼다 */
function skeletonInPage() {
  const norm = s => String(s || '').replace(/\s+/g, '');
  const LBL = /금액|소득세|지방세|원천|세액|세전|세후|부가세|세금|지급|합계|총액|총계|소계|이체|공제|차감|인원|단가|구분|수령|필요경비|과세|강사료|강의료|인건비|수당/;
  const body = norm(document.body ? document.body.innerText : '');
  const out = [];
  Array.from(document.querySelectorAll('table')).forEach((tb, ti) => {
    Array.from(tb.rows || []).forEach(tr => {
      if (tr.closest('table') !== tb) return;
      const cells = Array.from(tr.cells).map(c => { const t = norm(c.textContent); if (!t) return ''; if (/^\(?[\d,]+\)?원?$/.test(t)) return t.replace(/원$/, ''); if (/\d/.test(t) && /-/.test(t)) return '#'; if (t.length <= 14 && LBL.test(t)) return t; return '·'; });
      if (cells.some(x => x && x !== '·')) out.push(ti + ':' + cells.join('|'));
    });
  });
  return { len: body.length, perm: /열람할권한이없/.test(body), kw: (body.match(/기타소득|사업소득|원천징수|원천세|첨부/g) || []).filter((v, i, a) => a.indexOf(v) === i).join(','), frames: document.querySelectorAll('iframe').length, skel: out.slice(0, 40).join('\n').slice(0, 900) };
}
/* 짝짓기 근거 읽기 (브라우저 안에서 실행): 계좌이체 표(머리글에 '이체금액'과 '예금주'가 있는 표)의 예금주 이름과 '출금계좌' 칸의 계좌번호.
   같은 사업·같은 금액의 지결이 여럿일 때 어느 요청의 문서인지 가르는 데만 쓴다. 지급계좌·주민번호는 읽지 않는다. 칸 합치기(colspan)를 풀어 자리로 찾는다 */
function evidenceInPage() {
  const norm = s => String(s || '').replace(/\s+/g, ''); const payees = [], payAccts = [];
  const add = (a, v) => { if (v && a.indexOf(v) < 0) a.push(v); };
  const ACC = /\d{2,6}-\d{2,6}-\d{2,8}(?:-\d{1,6})?|\d{10,16}/g;
  const spread = tr => { const out = []; Array.from(tr.cells).forEach(c => { for (let i = 0; i < Math.max(1, c.colSpan || 1); i++) out.push({ c, t: norm(c.textContent), first: i === 0 }); }); return out; };
  Array.from(document.querySelectorAll('table')).forEach(tb => {
    const trs = Array.from(tb.rows || []).filter(tr => tr.closest('table') === tb);
    const hi = trs.findIndex(tr => { const t = Array.from(tr.cells).map(c => norm(c.textContent)); return t.some(x => /^이체금액/.test(x) && x.length < 12) && t.some(x => /^예금주/.test(x) && x.length < 12); }); if (hi < 0) return;
    const h = spread(trs[hi]); const w = h.length; const off = h.findIndex(x => /^예금주/.test(x.t)) - h.findIndex(x => /^이체금액/.test(x.t)); const outCols = h.map((x, i) => /^(출금|지출)(계좌|통장)/.test(x.t) ? i : -1).filter(i => i >= 0);
    trs.slice(hi + 1).forEach(tr => { const r = spread(tr);
      if (r.length === w) outCols.forEach(i => { (r[i].t.match(ACC) || []).forEach(a => add(payAccts, a)); });
      /* 출금계좌 칸이 아래로 합쳐져(rowspan) 칸 수가 줄어도 되도록, 금액 칸에서 센 거리로 예금주 칸을 찾는다 */
      let k = -1; r.forEach((x, i) => { if (x.first && /^[\d,]{3,}원?(\(.*\))?$/.test(x.t) && /,/.test(x.t)) k = i; }); const n = k >= 0 && r[k + off] ? r[k + off].t.replace(/[(\[（].*$/, '') : '';
      if (/^[가-힣A-Za-z.]{2,30}$/.test(n) && !/상상우리|합계|예금주|원천세/.test(n)) add(payees, n); });
  });
  const body = document.body ? document.body.innerText : ''; const re = /(?:출금|지출)\s*(?:계좌|통장)[^\d\n]{0,24}(\d[\d-]{8,22}\d)/g; let m; while ((m = re.exec(body))) add(payAccts, m[1]);
  return { payees: payees.slice(0, 200), payAccts: payAccts.slice(0, 10) };
}
/* v5: 명단이 길어 본문에 금액·이름을 적지 않은 문서도 짝짓도록, 본문에 적힌 금액들(nums)과 요청번호(refs, 예: R2612-033)를 읽는다 (브라우저 안에서 실행) */
function bodyInPage() {
  const t = document.body ? String(document.body.innerText || '') : ''; const nums = [], refs = []; const add = (a, v) => { if (v && a.indexOf(v) < 0) a.push(v); }; let m;
  const re1 = /(^|[^\d,.\-])(\d{1,3}(?:,\d{3})+)(?!,?\d)(?!-)/g; while ((m = re1.exec(t))) add(nums, Number(m[2].replace(/,/g, '')));
  const re2 = /(^|[^\d,.\-])(\d{4,9})\s*원/g; while ((m = re2.exec(t))) add(nums, Number(m[2]));
  (t.toUpperCase().match(/R\d{4}-\d{3,4}(?!\d)/g) || []).forEach(v => add(refs, v));
  return { nums: nums.filter(v => v >= 1000).slice(0, 80), refs: refs.slice(0, 20), income: /기타소득|사업소득|원천징수|원천세/.test(t.replace(/\s+/g, '')) };
}
/* v5: 첨부 파일 이름. 문서 화면 안의 첨부 목록 틀(/gw/ajaxFileUploadProcView.do, "일반첨부파일 9개(95.16 MB) 1. 지급요청서.xlsx (17.33 KB) …")에 적힌 글자만 읽는다.
   파일은 열지도 내려받지도 않는다. 엑셀 이름과 요청번호가 든 이름만 돌려준다(통장사본·신분증 같은 다른 첨부 이름은 버린다) */
function filesInPage() {
  const docs = []; const walk = d => { if (!d || docs.indexOf(d) >= 0) return; docs.push(d); Array.from(d.querySelectorAll('iframe,frame')).forEach(f => { let c = null; try { c = f.contentDocument; } catch (e) {} walk(c); }); }; walk(document);
  const EXT = /\.(?:xlsx?|xlsm|csv|hwpx?|pdf|docx?|pptx?|zip|jpe?g|png)$/i; const SIZE = /\(\s*[\d.,]+\s*(?:bytes?|[KMG]?B)\s*\)/i; const all = []; let ready = false;
  const add = v => { const n = String(v || '').replace(/\s+/g, ' ').replace(SIZE, '').trim().replace(/^(?:(?:미리보기|다운로드|저장|보기|삭제)\s*)+/, ''); if (EXT.test(n) && n.length <= 200 && all.indexOf(n) < 0) all.push(n); };
  docs.forEach(d => { const t = d.body ? String(d.body.innerText || d.body.textContent || '') : ''; if (d !== document && /첨부파일\s*[1-9]\d*\s*개/.test(t)) ready = true;
    if (SIZE.test(t)) t.replace(/\s+/g, ' ').split(/\(\s*[\d.,]+\s*(?:bytes?|[KMG]?B)\s*\)/i).forEach(add);
    Array.from(d.querySelectorAll('a,span,td,li,p,div,label')).forEach(x => { if (x.children.length === 0) { const s = x.textContent.trim(); if (s.length <= 220) add(s); } const ti = x.getAttribute('title'); if (ti && ti.length <= 220) add(ti); }); });
  const keep = all.filter(n => /\.(?:xlsx?|xlsm|csv)$/i.test(n) || /R\d{4}-\d{3}/i.test(n)).map(n => n.replace(/\d{6}\s*-?\s*[1-8]\d{6}/g, '#'));
  return { ready: ready || all.length > 0, total: all.length, names: keep.slice(0, 30) };
}
const INCOME_TITLE = /기타소득|사업소득|원천|강사|강의|인건비|매니저|활동비|수당|사례비/;
let lastDiag = null; /* 마지막 실행의 금액 진단 (dozone-sync.js 가 sync.log·웹앱 카드 상태로 보낸다) */

async function readBizbox(src, opts) {
  const { chromium } = require('playwright');
  const base = (src.url || 'https://gw.openknowl.com').replace(/\/$/, '');
  const stateFile = path.resolve(__dirname, src.stateFile || 'bizbox-state.json');
  const headed = !!(opts && opts.headed);
  const browser = await chromium.launch({ headless: !headed });
  const context = await browser.newContext(fs.existsSync(stateFile) ? { storageState: stateFile } : {});
  const page = await context.newPage();
  try {
    /* 1) 로그인 상태 확인. 없으면 --headed(연동 시험.bat)에서 담당자가 브라우저 창에 직접 로그인하고, 그 상태를 stateFile 에 저장해 이후 자동 실행에 재사용한다 */
    await page.goto(base + '/gw/userMain.do', { waitUntil: 'domcontentloaded' });
    const needLogin = async () => /egovLoginUsr|bizbox\.do$/.test(page.url()) || (await page.locator('#userPw').count()) > 0;
    if (await needLogin()) {
      if (!headed) throw new Error('그룹웨어 로그인 상태가 없거나 만료되었습니다. "연동 시험.bat"을 실행해 브라우저 창에서 직접 로그인하면 저장됩니다');
      await page.goto(base + '/gw/uat/uia/egovLoginUsr.do', { waitUntil: 'domcontentloaded' });
      console.log('브라우저 창에서 그룹웨어에 로그인하세요 (2차 인증까지). 최대 3분 기다립니다… 브라우저 창은 직접 닫지 마세요. 다 읽으면 저절로 닫힙니다.');
      const t0 = Date.now(); while (Date.now() - t0 < 180000) { await page.waitForTimeout(2000); if (!(await needLogin())) break; }
      if (await needLogin()) throw new Error('3분 안에 로그인이 확인되지 않았습니다. "연동 시험.bat"을 다시 실행해 주세요');
      await page.waitForTimeout(2000); await context.storageState({ path: stateFile }); console.log('로그인 상태를 저장했습니다. 다음부터는 자동으로 들어갑니다. 이어서 문서를 읽습니다(몇 분 걸릴 수 있음).'); try { fs.appendFileSync(path.join(__dirname, 'sync.log'), new Date().toISOString() + ' 그룹웨어 로그인 저장(연동 시험)' + String.fromCharCode(10)); } catch (e) {}
    }
    /* 2) 전체결재문서 목록 (최근 days 일, 지출결의서(계좌이체), 종결) */
    const days = Number(src.days || 60); const to = new Date(), from = new Date(Date.now() - days * 86400000);
    await page.goto(base + '/eap/ea/doc/EaTotal.do?menu_no=2002140000', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(1500);
    const list = await page.evaluate(async ({ from, to, formNm, sts }) => { const out = []; for (let p = 1; p <= 3; p++) { const body = new URLSearchParams({ page: String(p), pageSize: '500', sortField: '', sortType: '', p_search_comp: '', p_content: '', p_doc_no: '', p_dept_nm: '', p_draft_nm: '', p_form_nm: formNm, p_doc_sts: sts, p_subject: '', p_fr_dt: from, p_to_dt: to, p_excel_yn: '' }).toString(); const r = await fetch('/eap/ea/doc/EaTotalDoc.do', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8', 'X-Requested-With': 'XMLHttpRequest' }, body, credentials: 'include' }); const t = await r.text(); let j; try { j = JSON.parse(t); } catch (e) { return { error: t.slice(0, 200) }; } out.push(...(j.list || [])); if (!j.list || j.list.length < 500) break; } return { list: out }; }, { from: ymd(from), to: ymd(to), formNm: src.formName || '지출결의서(계좌이체)', sts: src.docSts || '' });
    if (!list || !Array.isArray(list.list)) throw new Error('목록을 읽지 못했습니다: ' + JSON.stringify(list).slice(0, 200));
    const formRe = new RegExp(src.formFilter || '지출결의서\\(계좌이체\\)'); const titleRe = (src.titleFilter && src.titleFilterStrict) ? new RegExp(src.titleFilter) : null; /* 제목 필터는 titleFilterStrict:true 일 때만. 기본은 지출결의서(계좌이체) 전부를 읽는다(제목에 기타소득 등이 없는 팀의 문서도 짝짓기 대상) */
    const uniq = {}; list.list.forEach(d => { uniq[d.DOC_ID] = d; });
    const docs = Object.values(uniq).filter(d => formRe.test(txt(d.FORM_NM)) && (!titleRe || titleRe.test(txt(d.DOC_TITLE)))).sort((a, b) => (a.CREATED_DT < b.CREATED_DT ? -1 : 1));
    console.log(`그룹웨어 전체결재문서 ${list.list.length}건 중 대상 ${docs.length}건 (${ymd(from)}~${ymd(to)}, 상태 ${src.docSts || '전체'})`);
    /* 3) 상세에서 금액·시행일 */
    /* 3) 상세에서 금액·시행일. 한 번 읽은 문서는 bizbox-cache.json 에 기억해 두고(문서번호+상태 기준) 다음 실행에서는 새로 올라왔거나 상태가 바뀐 문서만 연다.
          문서 3건을 동시에 열고, 화면이 그려지면 바로 읽어 시간을 줄인다. 진행 상황을 창에 표시한다 */
    const cacheFile = path.resolve(__dirname, src.cacheFile || 'bizbox-cache.json'); let cache = {};
    try { cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) || {}; } catch (e) { cache = {}; }
    /* 다시 읽는 문서: 새 문서·상태가 바뀐 문서·지난번에 열지 못한 문서(failed). 0원으로 읽힌 소득 문서(제목 기준)는 읽기 방식 v3 로 한 번 더(금액 진단 포함).
       예전에는 화면을 열다 실패해도 0원을 "읽음"으로 기억해 상태가 바뀔 때까지 다시 열지 않았다(2026-12-07 발견) */
    const READER_V = 5; /* v4: 소득 문서의 출금계좌·예금주, v5: 첨부 파일 이름·본문 금액·요청번호 → 최근 45일 소득 문서는 한 번 다시 연다 */ const recentFrom = ymd(new Date(Date.now() - 45 * 86400000));
    const toRead = docs.filter(d => { const c = cache[txt(d.DOC_NO)]; if (!c || c.sts !== txt(d.DOC_STS) || c.failed) return true; if ((c.v || 0) >= READER_V) return false; if (INCOME_TITLE.test(txt(d.DOC_TITLE)) && dateStr(d.CREATED_DT) >= recentFrom) return true; if (c.gross > 0 || (c.v || 0) >= 3) return false; return c.v !== 2 || INCOME_TITLE.test(txt(d.DOC_TITLE)); });
    console.log(`상세 읽기: 새로 읽을 문서 ${toRead.length}건, 기억해 둔 문서 ${docs.length - toRead.length}건`);
    const details = {}; let done = 0; const t0 = Date.now(); const diagDocs = []; const diagCnt = { income: 0, row: 0, ratio: 0, transfer: 0, zero: 0, failed: 0, withFiles: 0, named: 0, refs: 0 };
    async function readOne(pg, d) {
      let detail = { gross: 0, net: 0, wh: 0, execDate: '', how: '' }; let failed = '', sk = null, ev = null, bd = null, fl = null; const nFiles = Number(d.FILE_CNT) || 0;
      try {
        await pg.goto(`${base}/eap/ea/docpop/EAAppDocViewPop.do?doc_id=${d.DOC_ID}&form_id=${d.FORM_ID}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
        const loaded = await pg.waitForFunction(() => document.body && document.body.innerText.replace(/\s/g, '').length > 200, null, { timeout: 10000 }).then(() => true).catch(() => false);
        await pg.waitForTimeout(700); detail = await pg.evaluate(extractInPage);
        bd = await pg.evaluate(bodyInPage).catch(() => null);
        if (nFiles > 0) { /* 첨부 목록 틀은 본문보다 조금 늦게 뜬다 */ const until = Date.now() + 6000; for (;;) { fl = await pg.evaluate(filesInPage).catch(() => null); if ((fl && fl.ready) || Date.now() > until) break; await pg.waitForTimeout(400); } }
        if (INCOME_TITLE.test(txt(d.DOC_TITLE))) ev = await pg.evaluate(evidenceInPage).catch(() => null);
        if (!(detail.gross > 0) && INCOME_TITLE.test(txt(d.DOC_TITLE))) sk = await pg.evaluate(skeletonInPage).catch(() => null);
        if (!loaded && !(detail.gross > 0) && !(sk && sk.perm)) failed = '화면이 다 뜨지 않음';
      } catch (e) { failed = String(e.message).split('\n')[0].slice(0, 80); console.log('  상세 읽기 실패', d.DOC_NO, failed); }
      const inc = INCOME_TITLE.test(txt(d.DOC_TITLE)) || !!(bd && bd.income); const names = fl ? fl.names : []; const refs = (bd ? bd.refs : []).slice(); names.forEach(n => (n.toUpperCase().match(/R\d{4}-\d{3,4}(?!\d)/g) || []).forEach(v => { if (refs.indexOf(v) < 0) refs.push(v); }));
      if (nFiles > 0 && inc) { diagCnt.withFiles++; if (fl && fl.total) diagCnt.named++; } if (refs.length) diagCnt.refs++;
      details[txt(d.DOC_NO)] = detail; cache[txt(d.DOC_NO)] = Object.assign({ sts: txt(d.DOC_STS), gross: detail.gross || 0, net: detail.net || 0, wh: detail.wh || 0, execDate: detail.execDate || '', how: detail.how || '', v: READER_V, readAt: new Date().toISOString() }, ev && ev.payees.length ? { payees: ev.payees } : {}, ev && ev.payAccts.length ? { payAccts: ev.payAccts } : {}, refs.length ? { refs } : {}, inc ? { income: true } : {}, inc && names.length ? { files: names } : {}, inc && bd && bd.nums.length ? { nums: bd.nums } : {}, failed ? { failed } : {});
      if (INCOME_TITLE.test(txt(d.DOC_TITLE))) { diagCnt.income++; if (failed) diagCnt.failed++; else if (detail.gross > 0) diagCnt[detail.how] = (diagCnt[detail.how] || 0) + 1; else diagCnt.zero++;
        if (!(detail.gross > 0)) diagDocs.push({ no: txt(d.DOC_NO), at: txt(d.CREATED_DT), files: Number(d.FILE_CNT) || 0, failed, sk }); }
      done++; if (done % 5 === 0 || done === toRead.length) console.log(`  읽는 중 ${done}/${toRead.length} (${Math.round((Date.now() - t0) / 1000)}초)`);
    }
    const queue = toRead.slice(); const workers = [];
    for (let w = 0; w < Math.min(3, queue.length); w++) {
      workers.push((async () => { const pg = await context.newPage(); try { while (queue.length) { const d = queue.shift(); await readOne(pg, d); } } finally { await pg.close().catch(() => {}); } })());
    }
    await Promise.all(workers);
    diagDocs.sort((a, b) => (a.at < b.at ? 1 : -1)); /* 최근 문서부터 */
    lastDiag = { cnt: diagCnt, docs: diagDocs };
    try { fs.writeFileSync(cacheFile, JSON.stringify(cache)); } catch (e) {}
    const items = [];
    for (const d of docs) {
      const c = cache[txt(d.DOC_NO)] || {}; const detail = details[txt(d.DOC_NO)] || { gross: c.gross || 0, net: c.net || 0, wh: c.wh || 0, execDate: c.execDate || '' };
      /* 결재 중 문서도 보내되 웹앱은 종결(최종 결재권자 승인, DOC_STS 90)된 건만 품의번호로 적고 결재 중은 보류한다. 반려·회수 등은 상태 이름을 보고 웹앱이 품의번호를 비운다. 지급일자는 경영기획실이 엑셀에서 적으므로 시행일자는 참고용 */
      const exec = dateStr(detail.execDate);
      items.push({ approvalNo: txt(d.DOC_NO), title: txt(d.DOC_TITLE), amount: detail.gross || 0, net: detail.net || 0, wh: detail.wh || 0, date: dateStr(d.CREATED_DT), execDate: exec, status: txt(d.DOC_STSNM) + (exec ? '·시행' : ''), drafter: txt(d.USER_NM), dept: txt(d.DEPT_NM), confirmed: txt(d.DOC_STS) === '90' || !!exec, payees: c.payees || [], payAccts: c.payAccts || [], ...(c.refs ? { refs: c.refs } : {}), ...(c.income ? { income: true } : {}), ...(c.files ? { files: c.files } : {}), ...(c.nums ? { nums: c.nums } : {}) });
    }
    return items;
  } finally { await browser.close(); }
}
/* 저장된 로그인 상태가 아직 유효한지만 본다(--auto 가 10분마다 호출). 유효하면 상태 파일을 다시 저장해 세션이 끊기지 않게 한다 */
async function checkLogin(src) {
  const { chromium } = require('playwright');
  const base = (src.url || 'https://gw.openknowl.com').replace(/\/$/, ''); const stateFile = path.resolve(__dirname, src.stateFile || 'bizbox-state.json');
  if (!fs.existsSync(stateFile)) return { loggedIn: false, reason: 'no-state' };
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({ storageState: stateFile }); const page = await context.newPage();
    await page.goto(base + '/gw/userMain.do', { waitUntil: 'domcontentloaded', timeout: 30000 }); await page.waitForTimeout(800);
    const need = /egovLoginUsr|bizbox\.do$/.test(page.url()) || (await page.locator('#userPw').count()) > 0;
    if (!need) await context.storageState({ path: stateFile });
    return { loggedIn: !need };
  } finally { await browser.close(); }
}
module.exports = { readBizbox, checkLogin, getDiag: () => lastDiag };
