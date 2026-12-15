// scrape.mjs — 경쟁사 주문서 공개 재고를 하루 1회 저장하고 README 리포트를 다시 그립니다.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from 'fs';

const ORDER_PAGE = 'https://wangyoungeun2036.github.io/as/order.html';
const NS = 'ORDER_PROD';

function kstDateStr(d = new Date()) {
  const k = new Date(d.getTime() + 9 * 3600 * 1000);
  return k.toISOString().slice(0, 10);
}
function kstIso(d = new Date()) {
  const k = new Date(d.getTime() + 9 * 3600 * 1000);
  return k.toISOString().slice(0, 19) + '+09:00';
}

async function main() {
  // 1) 공개 페이지에서 접속 정보 추출 (방문자 누구나 받는 공개 값)
  const html = await (await fetch(ORDER_PAGE)).text();
  const seg = html.slice(html.indexOf('SUPABASE_CONFIG'));
  const url = (seg.match(/https:\/\/[a-z0-9]+\.supabase\.co/) || [])[0];
  const key = (seg.match(/key\s*:\s*["'`]([^"'`]+)["'`]/) || [])[1];
  if (!url || !key) throw new Error('config not found in page');

  // 2) 공개 재고 데이터 읽기 (화면 품절 표시에 쓰이는 그 데이터)
  const res = await fetch(url + '/rest/v1/kv_store?ns=eq.' + NS + '&select=k,v', {
    headers: { apikey: key, Authorization: 'Bearer ' + key }
  });
  if (!res.ok) throw new Error('kv_store fetch failed: ' + res.status);
  const rows = await res.json();

  // 현재 상품 구조: ord_cfg_cp_<id> = 상품(재고·품절·제목·코드·가격), ord_cprod_cp_<id> = 이미지
  // (옛 ord_cfg_<6자리>는 재고가 빠진 잔재라 무시, 주문·고객 등 다른 키도 모두 무시)
  const items = {};
  const images = {};
  for (const row of rows) {
    const kk = String(row.k || '');
    let v = row.v;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch (e) { continue; } }
    if (!v || typeof v !== 'object') continue;
    if (/^ord_cfg_cp_/.test(kk)) {
      const code = String(v.code || '').trim();
      if (!/^\d{3,}$/.test(code)) continue;
      const stock = (v.stock === '' || v.stock == null) ? null : Number(v.stock);
      items[code] = { t: String(v.title || ''), s: stock, o: !!v.soldout, p: Number(v.price) || 0 };
    } else if (/^ord_cprod_cp_/.test(kk)) {
      const code = String(v.code || '').trim();
      if (!/^\d{3,}$/.test(code)) continue;
      if (v.img && String(v.img).startsWith('data:')) images[code] = v.img;
    }
  }
  if (Object.keys(items).length === 0) throw new Error('no items parsed');

  // 3) 당일 '오픈' 스냅샷 저장 (하루 1회만 = 그날 첫 실행 ≈ 00:00 기준, 이후 실행은 덮어쓰지 않음)
  if (!existsSync('data')) mkdirSync('data');
  const date = kstDateStr();
  if (!existsSync('data/' + date + '.json')) {
    writeFileSync('data/' + date + '.json', JSON.stringify({ date: date, ts: kstIso(), items: items }));
  }

  // 3-1) 상품 이미지 저장 (매번 덮어씀 — 히스토리에 누적되지 않음)
  writeFileSync('images.json', JSON.stringify(images));

  // 3-2) 대시보드 실시간 조회용 공개 접속 정보 (경쟁사 사이트가 방문자 누구에게나 내려주는 공개 값)
  writeFileSync('meta.json', JSON.stringify({ url: url, key: key, ts: kstIso() }));

  // 3-3) 신상품 감지: 처음 본 상품코드의 첫 등장 시각 기록 (최초 실행분은 null = 신상품 아님)
  const firstRun = !existsSync('data/seen.json');
  let seen = {};
  if (!firstRun) { try { seen = JSON.parse(readFileSync('data/seen.json', 'utf8')); } catch (e) {} }
  const nowIso = kstIso();
  for (const code of Object.keys(items)) {
    if (!seen[code]) seen[code] = { first: firstRun ? null : nowIso, title: items[code].t, price: items[code].p };
  }
  writeFileSync('data/seen.json', JSON.stringify(seen));

  // 4) README 리포트 다시 그리기
  writeReadme();
}

function loadSnaps() {
  if (!existsSync('data')) return [];
  return readdirSync('data')
    .filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort()
    .map(f => JSON.parse(readFileSync('data/' + f, 'utf8')));
}

const won = n => '₩' + Math.round(n).toLocaleString('ko-KR');
const num = n => Number(n).toLocaleString('ko-KR');

function writeReadme() {
  const snaps = loadSnaps();
  let md = '# 📊 경쟁사 판매 추적\n\n> 자동 갱신: ' + kstIso() + ' · 매일 00:00(KST)\n\n';

  if (snaps.length < 2) {
    md += '첫 스냅샷을 저장했어요. 내일 00:00 스냅샷이 쌓이면 여기에 **판매량 집계**가 나타납니다.\n\n';
    md += currentStockTable(snaps[snaps.length - 1]);
    md += footer();
    writeFileSync('README.md', md);
    return;
  }

  const cur = snaps[snaps.length - 1];
  const prev = snaps[snaps.length - 2];

  const rows = [];
  let totUnits = 0, totRev = 0;
  for (const code of Object.keys(cur.items)) {
    const c = cur.items[code], p = prev.items[code];
    if (!p || c.s == null || p.s == null) continue;
    const sold = p.s - c.s;
    rows.push({ code: code, title: c.t || code, sold: sold, stock: c.s, price: c.p, soldout: c.o });
    if (sold > 0) { totUnits += sold; totRev += sold * c.p; }
  }

  const avgSold = computeAvgSold(snaps);
  const top = rows.filter(r => r.sold > 0).sort((a, b) => b.sold - a.sold)[0];

  md += '## 🧾 판매 요약\n';
  md += '- 집계 구간: **' + prev.date + ' → ' + cur.date + '**\n';
  md += '- 총 판매(추정): **' + num(totUnits) + '개**, 매출(추정): **' + won(totRev) + '**\n';
  if (top) md += '- 최다 판매: **' + top.title + '** (' + num(top.sold) + '개)\n';
  md += '\n## 📦 상품별 (판매 많은 순)\n\n';
  md += '| 상품 | 판매 | 매출(추정) | 현재고 | 소진 예상 |\n|---|---:|---:|---:|---:|\n';
  for (const r of rows.slice().sort((a, b) => b.sold - a.sold)) {
    let soldCell = r.sold > 0 ? num(r.sold) + '개' : (r.sold < 0 ? '+' + num(-r.sold) + ' 재입고' : '0');
    const rev = r.sold > 0 ? won(r.sold * r.price) : '-';
    const a = avgSold[r.code];
    let exp = (r.soldout || r.stock === 0) ? '품절' : (a && a > 0 ? '~' + num(Math.floor(r.stock / a)) + '일' : '-');
    md += '| ' + r.title + ' | ' + soldCell + ' | ' + rev + ' | ' + num(r.stock) + ' | ' + exp + ' |\n';
  }

  md += '\n## 📈 최근 판매 추이 (일 합계·추정)\n\n';
  const daily = [];
  for (let i = 1; i < snaps.length; i++) {
    const a = snaps[i - 1], b = snaps[i];
    let s = 0;
    for (const code of Object.keys(b.items)) {
      const bc = b.items[code], ac = a.items[code];
      if (!ac || bc.s == null || ac.s == null) continue;
      const d = ac.s - bc.s;
      if (d > 0) s += d;
    }
    daily.push({ date: b.date, sold: s });
  }
  const recent = daily.slice(-14);
  const max = Math.max(1, ...recent.map(d => d.sold));
  for (const d of recent) {
    const bar = '▇'.repeat(Math.round((d.sold / max) * 20)) || '·';
    md += '`' + d.date + '` ' + bar + ' ' + num(d.sold) + '개\n';
  }
  md += '\n' + footer();
  writeFileSync('README.md', md);
}

function computeAvgSold(snaps) {
  const last = snaps.slice(-8);
  const acc = {}, cnt = {};
  for (let i = 1; i < last.length; i++) {
    const a = last[i - 1], b = last[i];
    for (const code of Object.keys(b.items)) {
      const bc = b.items[code], ac = a.items[code];
      if (!ac || bc.s == null || ac.s == null) continue;
      const d = ac.s - bc.s;
      if (d >= 0) { acc[code] = (acc[code] || 0) + d; cnt[code] = (cnt[code] || 0) + 1; }
    }
  }
  const avg = {};
  for (const code in acc) avg[code] = cnt[code] ? acc[code] / cnt[code] : 0;
  return avg;
}

function currentStockTable(snap) {
  if (!snap) return '';
  let md = '## 📦 현재 재고\n\n| 상품 | 현재고 | 상태 |\n|---|---:|---|\n';
  const entries = Object.entries(snap.items).sort((a, b) => (b[1].s || 0) - (a[1].s || 0));
  for (const e of entries) {
    const it = e[1];
    const st = (it.o || it.s === 0) ? '품절' : '판매중';
    md += '| ' + (it.t || e[0]) + ' | ' + (it.s == null ? '-' : num(it.s)) + ' | ' + st + ' |\n';
  }
  return md + '\n';
}

function footer() {
  return '---\nℹ️ 경쟁사 주문 내역은 볼 수 없어, **공개 재고의 감소분**으로 추정한 값입니다. 재입고가 있으면 그날 판매는 실제보다 적게 잡히고 "재입고"로 표시됩니다. 정확한 매출이 아닌 **추세 참고용**입니다.\n';
}

main().catch(e => { console.error(e); process.exit(1); });
