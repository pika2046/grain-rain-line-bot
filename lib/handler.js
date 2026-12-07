// 訊息處理：會話狀態＋訂單狀態機＋LINE reply＋客人檔案
const { chat } = require('./llm');
const db = require('./customer-db');
const { holidayName, parsePickupDate, taiwanToday } = require('./holidays');

const CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN;
const BOSS_USER_ID = process.env.BOSS_USER_ID; // 老闆私人 LINE 的 userId（U 開頭），有設才推播

// 自取訂單（2026-12-07 老闆指示，取代 2026-11-03 的舊規則）：客人說要自取（自己來拿、
// 外帶、現場取、過去拿、順路過去拿、取餐時間／取餐人）就是自取，LINE 直接登記自取預訂，
// 絕對不要問他要外送地址；收據與老闆推播註明「自取」。
// 背景：2026-11-03 唐小姐自取單到店無餐可取後封鎖，當時改為自取一律導向線上點餐系統；
// 2026-12-07 慧菁（成大）自取 8 盒，艾琳卻連問兩次外送地址，老闆親自接手登記後指示：
// 自取由 LINE 直接接單，只問電話（沒給時）。外送單仍要地址才能成立。
const PICKUP_ORDER_URL = 'line://app/1607331440-2dNpzWeB?type=order&id=d3f611418e5e4edb8eeb0bb754af3317';
const PICKUP_RE = /自取|自己拿|現場取|過去拿|來拿|到店取|外帶|自己來拿|我去拿|親取|取餐/;

// 會話記憶：改由試算表持久化（lib/customer-db.js），重啟/部署不再遺失
const MAX_HISTORY = 20; // 只保留最近 20 則，避免 token 爆掉

// 老闆手動接管：暫停自動回覆（重啟後預設恢復，避免忘記開回來）
let manualPaused = false; // 全部暫停
let pauseUntil = 0;
const pausedUsers = new Map(); // 單一客人暫停：userId → 到期時間戳
let lastCustomer = null; // 最近一位客人的 userId（不含老闆本人）

// 確認 pattern：短訊息以確認詞開頭、且不含否定詞，才算成立
function isConfirmText(text) {
  const t = text.trim();
  if (t.length > 12) return false;
  return /^(確認|好|好的|可以|沒問題|OK|ok|對|確定|就這樣)/.test(t) && !/(不要|不行|取消|改|等一下)/.test(t);
}

// 解析取餐時間是星期幾（0=週日..6=週六），無法判斷回 null
function parseDayOfWeek(pickupTime) {
  if (!pickupTime) return null;
  const now = new Date();
  if (/大後天/.test(pickupTime)) { const d = new Date(now); d.setDate(d.getDate() + 3); return d.getDay(); }
  if (/後天/.test(pickupTime)) { const d = new Date(now); d.setDate(d.getDate() + 2); return d.getDay(); }
  if (/明天/.test(pickupTime)) { const d = new Date(now); d.setDate(d.getDate() + 1); return d.getDay(); }
  const weekM = pickupTime.match(/週([一二三四五六日天])/);
  if (weekM) return { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 }[weekM[1]];
  const mdM = pickupTime.match(/(\d{1,2})\/(\d{1,2})/) || pickupTime.match(/(\d{1,2})月(\d{1,2})[日號]/);
  if (mdM) {
    const d = new Date(now.getFullYear(), parseInt(mdM[1], 10) - 1, parseInt(mdM[2], 10));
    if (d.getTime() < now.getTime() - 86400000 * 30) d.setFullYear(d.getFullYear() + 1);
    return d.getDay();
  }
  return null;
}

// 判斷取餐時間是否為「今天」（當日外送攔截用）
function isTodayPickup(pickupTime) {
  if (!pickupTime) return true; // 沒給日期：視為當日
  if (/大後天|後天|明天/.test(pickupTime)) return false;
  if (/今天|今日/.test(pickupTime)) return true;
  const mdM = pickupTime.match(/(\d{1,2})\/(\d{1,2})/) || pickupTime.match(/(\d{1,2})月(\d{1,2})[日號]/);
  if (mdM) {
    const now = new Date();
    return parseInt(mdM[1], 10) === now.getMonth() + 1 && parseInt(mdM[2], 10) === now.getDate();
  }
  const weekM = pickupTime.match(/週([一二三四五六日天])/);
  if (weekM) {
    const d = { 日: 0, 天: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6 }[weekM[1]];
    return d === new Date().getDay();
  }
  return true; // 只有時間（如「中午12點」）：視為今天
}

// 作弊日營業日檢查（程式碼擋下，不靠 prompt）
function checkCheatDay(items, pickupTime) {
  const hasCheat = (items || []).some((i) => (i.name || '').includes('作弊日'));
  if (!hasCheat) return null;
  const day = parseDayOfWeek(pickupTime);
  if (day !== null && day !== 5 && day !== 6) {
    return '不好意思，作弊日餐點只有週五、週六才有供應喔！您選的時間沒有，要不要改成其他餐點，或改週五／六取餐呢？';
  }
  return null;
}

// 國定假日公休檢查（2026-10-26 老闆指示，程式碼擋下，不靠 prompt）：
// 取餐日是國定假日或補假 → 店休，不接當天的單
function checkHoliday(pickupTime) {
  const dateStr = parsePickupDate(pickupTime);
  const name = holidayName(dateStr);
  if (!name) return null;
  const [, m, d] = dateStr.split('-');
  return `不好意思，${parseInt(m, 10)}月${parseInt(d, 10)}日是${name}，店裡公休一天喔！要不要改成其他天取餐呢？`;
}

async function lineReply(replyToken, texts) {
  const res = await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      replyToken,
      messages: texts.slice(0, 5).map((t) => ({ type: 'text', text: t })),
    }),
  });
  if (!res.ok) throw new Error(`LINE reply ${res.status}: ${await res.text()}`);
}

async function linePush(to, texts) {
  const res = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${CHANNEL_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({
      to,
      messages: texts.slice(0, 5).map((t) => ({ type: 'text', text: t })),
    }),
  });
  if (!res.ok) throw new Error(`LINE push ${res.status}: ${await res.text()}`);
}

function orderSummary(order) {
  const lines = (order.items || []).map((i) => `・${i.name} x${i.qty}${i.note ? `（${i.note}）` : ''}`);
  return [
    '跟你確認一下訂單：',
    ...lines,
    `取餐時間：${order.pickup_time || '未填'}`,
    ...(order.delivery_type === 'pickup' ? ['取餐方式：自取'] : []),
    `姓名：${order.name || '未填'}　電話：${order.phone || '未填'}`,
    ...(order.address ? [`外送地址：${order.address}`] : []),
    ...(order.generalNote ? [`備註：${order.generalNote}`] : []),
    '沒問題請回「確認」，要改直接跟我說！',
  ].join('\n');
}

// ===== 金額核對（2026-11-17 老闆指示：訂單成立前艾琳要自己依菜單價重算總額，
// 客人自己算的總額不能直接採用；算錯要糾正）=====
// LINE 店內價：正式品名 → 單價
const PRICES = {
  '厚切舒肥嫩雞胸': 135, '韓式醬烤梅花豬': 135, '泰式打拋豬': 135, '嫩煎台南虱目魚柳': 135, '嫩煎虱目魚柳': 135,
  '綠野鮮蔬盒': 110,
  '海南雞腿排': 150, '和風壽喜牛丼': 150, '120%元氣雙拼': 160,
  '作弊日一號 阿嬤爌肉＋滷雞腿': 160, '作弊日二號 三倍壽喜牛丼': 199,
  '川味椒麻雞胸': 140, '川味椒麻雞腿': 155,
  '日式胡麻冷豆腐': 55, '和風胡麻豆腐': 55, '哈佛蔬菜湯': 55,
  '奶香金萱': 35, '高山青茶': 35, '復刻紅茶': 35, '雙韻紅茶': 35, '招牌鮮奶茶': 55,
  '地瓜': 35, '烤地瓜100g': 35, '紅藜麥飯': 15,
};
// 單點價：品名含「單點」時用這個（單點三主菜 65；知識庫單點寫法「舒肥嫩雞胸」也是 65）
const SINGLE_PRICES = {
  '厚切舒肥嫩雞胸': 65, '舒肥嫩雞胸': 65,
  '韓式醬烤梅花豬': 65, '嫩煎台南虱目魚柳': 65, '嫩煎虱目魚柳': 65,
};
// 餐盒品項（哈佛蔬菜湯加購 35 元的判斷：有餐盒才算加購價）
const LUNCHBOX_NAMES = new Set([
  '厚切舒肥嫩雞胸', '韓式醬烤梅花豬', '泰式打拋豬', '嫩煎台南虱目魚柳', '綠野鮮蔬盒',
  '海南雞腿排', '和風壽喜牛丼', '120%元氣雙拼',
  '作弊日一號 阿嬤爌肉＋滷雞腿', '作弊日二號 三倍壽喜牛丼',
  '川味椒麻雞胸', '川味椒麻雞腿',
]);

function priceOf(name) {
  if (!name) return null;
  const n = String(name).trim();
  if (n.includes('單點')) {
    const base = n.replace(/單點/g, '').replace(/[-－–:：()（）\s]/g, '').trim();
    const formal = ALIAS[base] || base;
    if (SINGLE_PRICES[formal] !== undefined) return SINGLE_PRICES[formal];
    if (PRICES[formal] !== undefined) return PRICES[formal];
  }
  if (PRICES[n] !== undefined) return PRICES[n];
  if (SINGLE_PRICES[n] !== undefined) return SINGLE_PRICES[n];
  const formal = ALIAS[n];
  if (formal && PRICES[formal] !== undefined) return PRICES[formal];
  for (const [k, v] of Object.entries(PRICES)) {
    if (k.includes(n) || n.includes(k)) return v;
  }
  return null;
}

// 依菜單價重算：回傳 { total, count, lines: [{name,qty,note,price,amount}], unknown: [沒價目的品名] }
// 哈佛蔬菜湯：有餐盒時每盒可加購一份 35 元，超過的份數用單點價 55 元
function computeTotal(order) {
  const items = order.items || [];
  const lunchboxCount = items
    .filter((i) => LUNCHBOX_NAMES.has(i.name) || (ALIAS[i.name] && LUNCHBOX_NAMES.has(ALIAS[i.name])))
    .reduce((a, i) => a + (i.qty || 0), 0);
  let soupBudget = lunchboxCount;
  let total = 0;
  let count = 0;
  const unknown = [];
  const lines = items.map((i) => {
    const qty = i.qty || 0;
    count += qty;
    if (/蔬菜湯|哈佛/.test(i.name)) {
      const at35 = Math.min(qty, soupBudget);
      const at55 = qty - at35;
      soupBudget -= at35;
      const amount = 35 * at35 + 55 * at55;
      total += amount;
      return { name: i.name, qty, note: i.note || null, price: at35 > 0 && at55 === 0 ? 35 : (at55 > 0 && at35 === 0 ? 55 : null), amount };
    }
    const p = priceOf(i.name);
    if (p == null) unknown.push(i.name);
    else total += p * qty;
    return { name: i.name, qty, note: i.note || null, price: p, amount: p == null ? null : p * qty };
  });
  return { total, count, lines, unknown };
}

// 成立後的收據（給客人）：品項＋金額＋取餐資訊，不再問「確認」
function orderReceipt(order, totalInfo, opts = {}) {
  const lines = totalInfo.lines.map((l) => `・${l.name} x${l.qty}${l.note ? `（${l.note}）` : ''}${l.amount != null ? ` $${l.amount}` : ''}`);
  const out = [
    opts.modified ? '訂單已更新，最新內容如下：' : '已幫您登記訂單，內容如下：',
    ...lines,
    `共 ${totalInfo.count} 個，總計 $${totalInfo.total} 元${totalInfo.unknown.length ? `（「${totalInfo.unknown.join('、')}」金額待店裡確認）` : ''}`,
    `取餐時間：${order.pickup_time || '未填'}`,
    ...(order.delivery_type === 'pickup' ? ['取餐方式：自取'] : []),
    `姓名：${order.name || '未填'}　電話：${order.phone || '未填'}`,
    ...(order.address ? [`外送地址：${order.address}`] : []),
    ...(order.generalNote ? [`備註：${order.generalNote}`] : []),
  ];
  if (opts.correction) out.push(opts.correction);
  out.push('如需修改直接跟我說喔！');
  return out.join('\n');
}

// 老闆推播內文：同收據內容＋金額更正說明（有的話）
function bossOrderText(order, totalInfo, opts = {}) {
  const lines = totalInfo.lines.map((l) => `・${l.name} x${l.qty}${l.note ? `（${l.note}）` : ''}${l.amount != null ? ` $${l.amount}` : ''}`);
  const out = [
    opts.modified ? '【訂單修改】' : '【新訂單】',
    ...lines,
    `共 ${totalInfo.count} 個，總計 $${totalInfo.total} 元${totalInfo.unknown.length ? `（「${totalInfo.unknown.join('、')}」金額待確認）` : ''}`,
    `取餐時間：${order.pickup_time || '未填'}`,
    ...(order.delivery_type === 'pickup' ? ['取餐方式：自取'] : []),
    `姓名：${order.name || '未填'}　電話：${order.phone || '未填'}`,
    ...(order.address ? [`外送地址：${order.address}`] : []),
    ...(order.generalNote ? [`備註：${order.generalNote}`] : []),
  ];
  if (opts.correction) out.push(opts.correction);
  return out.join('\n');
}

// 比對客人自算的數量／金額，產出更正說明（無誤回 null；有品項沒價目時不比總額，避免誤糾）
function checkStatedTotal(order, totalInfo) {
  const msgs = [];
  if (order.customer_total != null && !totalInfo.unknown.length && order.customer_total !== totalInfo.total) {
    msgs.push(`客人自算總額 ${order.customer_total} 元，依菜單正確應為 ${totalInfo.total} 元`);
  }
  if (order.customer_count != null && order.customer_count !== totalInfo.count) {
    msgs.push(`客人說共 ${order.customer_count} 個，品項合計是 ${totalInfo.count} 個`);
  }
  if (!msgs.length) return null;
  return {
    customer: `（小提醒：${msgs.join('；')}，我已用正確的登記喔）`,
    boss: `【金額更正】${msgs.join('；')}`,
  };
}

// 整筆備註合併：新的沒出現過就接在後面
function mergeGeneralNote(oldNote, newNote) {
  if (!newNote) return oldNote || null;
  if (!oldNote) return newNote;
  const parts = String(oldNote).split(/[、，,；;]/).map((s) => s.trim()).filter(Boolean);
  for (const p of String(newNote).split(/[、，,；;]/).map((s) => s.trim()).filter(Boolean)) {
    if (!parts.includes(p)) parts.push(p);
  }
  return parts.join('、');
}

// 品項備註關鍵字（歸屬到品項，不放整筆）
const NOTE_KW_RE = /(半飯換菜|不飯換菜|換菜|半飯|少飯|加飯|多飯|白飯換地瓜|換地瓜|不要飯|去飯|醬多|醬少|少醬|不要醬|不要青蔥醬|不要香蔥醬)/;
// 整筆共同要求關鍵字（放整筆備註）
const GLOBAL_KW_RE = /(不要筷子|不要袋子|不要湯匙|不要吸管|不要餐具|不用袋子|不用餐具|不用收據|不要收據|錢放[^，。；;\n]*|便當[^，。；;\n]*交給守衛[^，。；;\n]*|交給守衛[^，。；;\n]*)/;

// 整筆備註裡若是某品項的備註（少飯／半飯等），且本次訊息只提到該品項，
// 就把備註從整筆改掛到那個品項上（避免「只有泰式打拋豬少飯」被寫成整筆少飯）
// 2026-11-23 修（倩倩事故）：備註已掛在本次訊息提到的品項上時（LLM 已正確歸屬，
// 整筆的是救援重複抓到的同一備註），絕對不要再搬到別的品項——舊版只看「提到一個品項」
// 就搬，曾把半飯從整筆搬到壽喜牛丼（魚柳因客人寫「司目」沒被認成有提到），
// 壽喜牛丼被誤掛半飯。這種情況只從整筆移除，不搬動。
// 回傳處理後的整筆備註（null 表示已全部移走）
function moveItemNoteToItem(order, text) {
  if (!order.generalNote || !order.items) return order.generalNote || null;
  const m = order.generalNote.match(NOTE_KW_RE);
  if (!m) return order.generalNote;
  const note = m[0];
  const hasNote = (it) => (it.note || '').split('、').map((s) => s.trim()).includes(note);
  const mentioned = order.items.filter((i) => itemMentionedInText(i.name, text));
  if (mentioned.some(hasNote)) {
    // 備註已在提到的品項上：只從整筆移除，不搬動
    // 「只有 X 少飯」：沒被提到的品項上的同類備註也清除
    if (/只有|只/.test(text || '')) {
      for (const it of order.items) {
        if (!itemMentionedInText(it.name, text) && hasNote(it)) {
          const parts = (it.note || '').split('、').map((s) => s.trim()).filter((s) => s && s !== note);
          it.note = parts.length ? parts.join('、') : null;
        }
      }
    }
  } else if (mentioned.length === 1) {
    const target = mentioned[0];
    target.note = target.note && !target.note.includes(note) ? `${target.note}、${note}` : (target.note || note);
    // 「只有 X 少飯」：把同類備註從其他品項清除
    if (/只有|只/.test(text || '')) {
      for (const it of order.items) {
        if (it !== target && it.note === note) it.note = null;
      }
    }
  } else {
    return order.generalNote;
  }
  const rest = String(order.generalNote).split(/[、，,；;]/).map((s) => s.trim()).filter((s) => s && s !== note);
  return rest.length ? rest.join('、') : null;
}

// 已成立訂單的後續修改：依品名合併（改備註／改數量／加品項），不丟掉原有品項
// 回傳 true 表示有改到東西
function mergeOrderChange(order, fields, text) {
  let changed = false;
  const changeItems = (fields.items && fields.items.length) ? fields.items : null;
  if (changeItems) {
    for (const ci of changeItems) {
      if (!ci.name) continue;
      const target = (order.items || []).find((i) => i.name === ci.name);
      if (!target) {
        if (ci.qty === 0) continue;
        order.items.push({ name: ci.name, qty: ci.qty || 1, note: ci.note || null });
        changed = true;
        continue;
      }
      if (ci.qty === 0) {
        order.items = order.items.filter((i) => i !== target);
        changed = true;
        continue;
      }
      if (ci.qty && ci.qty !== target.qty) { target.qty = ci.qty; changed = true; }
      if (ci.note !== undefined && ci.note !== target.note) { target.note = ci.note; changed = true; }
    }
    // 「只有 X 少飯」：把同類備註從其他品項清除
    if (/只有|只/.test(text || '')) {
      const notes = changeItems.map((ci) => ci.note).filter(Boolean);
      for (const it of order.items) {
        if (!changeItems.some((ci) => ci.name === it.name) && notes.includes(it.note)) {
          it.note = null;
          changed = true;
        }
      }
    }
  }
  if (fields.pickup_time) {
    // 2026-11-24 修：相對說法（後天）不覆蓋已有的具體日期（11/26 11:30），見 normalizePickupTime
    const nt = normalizePickupTime(fields.pickup_time, order.pickup_time);
    if (nt && nt !== order.pickup_time) {
      order.pickup_time = nt;
      changed = true;
    }
  }
  // 2026-11-17 補：成立後改地址／電話也要更新（例：客人補一句「地址在永華路二段100號」），
  // 舊版只處理品項／時間／備註，地址改了不會進訂單
  if (fields.address && fields.address !== order.address) {
    order.address = fields.address;
    changed = true;
  }
  if (fields.phone && fields.phone !== order.phone) {
    order.phone = fields.phone;
    changed = true;
  }
  if (fields.generalNote) {
    const merged = mergeGeneralNote(order.generalNote, fields.generalNote);
    if (merged !== order.generalNote) { order.generalNote = merged; changed = true; }
  }
  return changed;
}

function orderChanged(a, b) {
  if (!a && !b) return false;
  if (!a || !b) return true;
  return JSON.stringify(a) !== JSON.stringify(b);
}

// 簡稱→正式品項（跟知識庫的簡稱對照表同步）
const ALIAS = {
  '雞胸': '厚切舒肥嫩雞胸', '舒肥雞': '厚切舒肥嫩雞胸',
  '梅花豬': '韓式醬烤梅花豬', '韓式烤梅花': '韓式醬烤梅花豬',
  '打拋豬': '泰式打拋豬', '泰式打拋豬': '泰式打拋豬', '泰式打拋': '泰式打拋豬', '打拋': '泰式打拋豬',
  // 2026-12-07 補（慧菁事故）：客人寫的正式品名是「泰式低脂打拋豬」（肉字版亦同），救援才認得
  '泰式低脂打拋豬': '泰式打拋豬', '泰式低脂打拋豬肉': '泰式打拋豬',
  '虱目魚': '嫩煎台南虱目魚柳', '魚柳': '嫩煎台南虱目魚柳', '魚': '嫩煎台南虱目魚柳',
  // 2026-11-23 補（倩倩事故）：客人常寫「嫩煎虱目魚柳」（知識庫寫法，無「台南」二字），
  // 且「虱目」常被打成「司目」；這幾個寫法都要能對到價錢與正式品名，否則總額會漏算
  '嫩煎虱目魚柳': '嫩煎台南虱目魚柳', '嫩煎司目魚柳': '嫩煎台南虱目魚柳',
  '司目魚柳': '嫩煎台南虱目魚柳', '司目魚': '嫩煎台南虱目魚柳',
  '壽喜牛': '和風壽喜牛丼', '牛肉丼': '和風壽喜牛丼', '牛丼': '和風壽喜牛丼',
  '雙拼': '120%元氣雙拼', '雙拼餐盒': '120%元氣雙拼',
  '綠野鮮蔬盒': '綠野鮮蔬盒', '鮮蔬盒': '綠野鮮蔬盒',
  '爌肉': '作弊日一號 阿嬤爌肉＋滷雞腿', '滷雞腿': '作弊日一號 阿嬤爌肉＋滷雞腿', '控肉': '作弊日一號 阿嬤爌肉＋滷雞腿', '控肉飯': '作弊日一號 阿嬤爌肉＋滷雞腿', '爌肉飯': '作弊日一號 阿嬤爌肉＋滷雞腿',
  '作弊日一號': '作弊日一號 阿嬤爌肉＋滷雞腿', '一號': '作弊日一號 阿嬤爌肉＋滷雞腿',
  '三倍牛': '作弊日二號 三倍壽喜牛丼', '作弊日二號': '作弊日二號 三倍壽喜牛丼', '二號': '作弊日二號 三倍壽喜牛丼',
  '海南雞腿排': '海南雞腿排', '海南雞': '海南雞腿排',
  '胡麻豆腐': '日式胡麻冷豆腐', '豆腐': '日式胡麻冷豆腐',
  '哈佛蔬菜湯': '哈佛蔬菜湯', '蔬菜湯': '哈佛蔬菜湯',
};
const SURNAMES = '王李張劉陳楊黃趙吳周徐孫馬朱胡郭何羅梁鄭謝宋唐鄧韓馮董蕭程曹袁許傅沈曾彭呂蘇盧蔣蔡賈丁魏薛葉閻余潘杜戴夏鍾汪田任姜范方石姚譚廖鄒熊金陸郝孔白崔康毛邱秦江史顧侯邵孟龍萬段雷錢湯尹黎易常武喬賀賴龔文林莊柯顏翁尤詹藍連';
const CN_NUM = { 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function toQty(s) {
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  if (CN_NUM[s] !== undefined) return CN_NUM[s];
  return 0;
}

// 中文數字轉數字（例：「七」→7、「十二」→12、「二十五」→25；只處理 99 以內的總數寫法）
// 2026-12-07 補（倩倩事故）：客人寫「總共七份」，救援的總數正則只認阿拉伯數字，沒抓到 7，
// 導致改單時總數核對沒跳出來、錯的收據直接發出去了。
function cnToNum(s) {
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  if (CN_NUM[s] !== undefined) return CN_NUM[s];
  const m = s.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
  if (m) return (m[1] ? CN_NUM[m[1]] : 1) * 10 + (m[2] ? CN_NUM[m[2]] : 0);
  return 0;
}

// ---- 數量／金額硬驗證（2026-11-24 邱小姐事故：南二中 11/26 外送單，LLM 把「2個」讀成 1 個，
// 魚柳、梅花豬各少 1 個，6 個／$785 誤登記成正確的 8 個／$1,055，客人自己抓出來。
// 教訓：LLM 抽出的數量不能直接信任，程式必須用客人原文逐行核對；算不攏就不登記。----
const AMOUNT_RE_SRC = '\\$?\\s*(\\d+)\\s*元|\\$\\s*(\\d+)';

// 逐行解析訂單行：每行（頓號分段）找最左邊的品項＋數量＋金額。
// 只認「有數量或有價格」的段（例：「雙拼是什麼？」沒有數量也沒有價格，不算點餐）。
// 團體訂單「名字：品項、品項 $285」這種共用一個總價的行，沒寫數量／價格的段也算（數量預設 1）。
// 回傳 [{ line, items: [{ name（正式品名）, qty（null＝沒寫）, note }], amount（整行寫出的金額加總，null＝沒寫） }]
function extractLineOrders(text) {
  const aliases = Object.keys(ALIAS).sort((a, b) => b.length - a.length);
  const qtyRe = /(?:([0-9一二兩三四五六七八九十]+)\s*[個盒份]|[xX×\*]\s*([0-9一二兩三四五六七八九十]+))/;
  const out = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let lineAmount = 0;
    for (const am of line.matchAll(new RegExp(AMOUNT_RE_SRC, 'g'))) lineAmount += parseInt(am[1] || am[2], 10);
    const items = [];
    for (const seg of line.split(/[、，；]/)) {
      const s = seg.trim();
      if (!s) continue;
      // 最左邊的品項（同位置取最長別名）；雙拼行括號裡的主菜不是另外的品項
      let best = null;
      for (const a of aliases) {
        if (a.length < 2) continue;
        const idx = s.indexOf(a);
        if (idx < 0) continue;
        if (!best || idx < best.idx || (idx === best.idx && a.length > best.alias.length)) best = { alias: a, idx };
      }
      if (!best) continue;
      const qm = s.match(qtyRe);
      const qty = qm ? toQty(qm[1] || qm[2]) : null;
      let segAmount = 0;
      for (const am of s.matchAll(new RegExp(AMOUNT_RE_SRC, 'g'))) segAmount += parseInt(am[1] || am[2], 10);
      if (qty == null && !segAmount) {
        // 沒數量也沒價格的段：只有在「整行有金額、且該段是裸品項（名字：品項／只有品名＋備註）」
        // 時才算點餐（團體訂單共用總價的行）；否則是提問或備註，不算。
        const afterAlias = s.slice(best.idx + best.alias.length);
        const bareItem = /^([柳肉丼餐盒]{0,3}\s*)?([（(][^）)]*[）)]\s*)?$/.test(afterAlias);
        const namePrefix = /^[^：:]{1,4}[：:]/.test(s.slice(0, best.idx + 1));
        if (!(lineAmount > 0 && (bareItem || namePrefix))) continue;
      }
      const segNotes = [...s.matchAll(new RegExp(NOTE_KW_RE.source, 'g'))].map((m) => m[0]);
      items.push({ name: ALIAS[best.alias], qty, note: segNotes.length ? segNotes.join('、') : null });
    }
    if (items.length) out.push({ line, items, amount: lineAmount || null });
  }
  return out;
}

// 用客人原文逐行核對並更正品項（LLM 或救援的抽取結果都可能錯數量；原文是唯一可信的依據）。
// - 每行寫明的數量（N個／N盒／N份／xN）直接採用，覆蓋抽取結果；沒寫數量時，單品項行可用金額反推
//   （金額÷單價，整除才認；湯可除 35 或 55）。
// - 抽取結果把多行併成一筆時（例：LLM 把梅花豬半飯 2 個＋原味 2 個併成半飯 4 個），按原文行拆開；
//   但「一號改成3盒」這種只改數量的訊息，行裡沒寫的備註要保留（加飯不動）。
// - 抽取結果裡沒有、但原文行裡有的品項，補進來（避免整行漏掉）。
// - 每行寫明的金額要對得上（數量 × 單價；或等於單價加總＝客人寫的是單價不是小計）；湯可接受 35（加購）或 55（單點）。
// - 本則訊息沒提到的品項不動（多輪對話累積的訂單不受影響）。
// 回傳 { items（更正後）, failed（逐行金額算不攏＝不能登記）, issues,
//        allLinesValidated（本則訊息每一行都核對得上：有金額且對得上，或每項都有明寫數量） }。
function reconcileItemsWithText(text, items, priorTotals) {
  const result = { items: (items || []).map((i) => ({ ...i })), failed: false, issues: [], allLinesValidated: false };
  const lines = extractLineOrders(text);
  if (!lines.length || !result.items.length) return result;
  const keyOf = (name, note) => `${ALIAS[name] || name}|${note || ''}`;
  // ---- 第一階段：逐行算有效數量＋驗金額 ----
  // effQty：明寫的數量為準；沒寫時，單品項行可用金額反推；都沒有時為 null（驗證時當 1 用）。
  // lineValidated：金額驗證通過，或該行每項都有明寫數量。
  let perLineOk = true;
  let validatedLines = 0;
  const lineGroups = new Map(); // 正式品名 → Map(備註 → 數量)，原文行是唯一可信的依據
  for (const ln of lines) {
    const effItems = ln.items.map((li) => {
      let effQty = li.qty;
      if (effQty == null && ln.items.length === 1 && ln.amount != null) {
        const p = priceOf(li.name);
        if (p && ln.amount % p === 0 && ln.amount / p >= 1 && ln.amount / p < 1000) effQty = ln.amount / p;
        else if (/蔬菜湯|哈佛/.test(li.name) && ln.amount % 35 === 0 && ln.amount / 35 >= 1 && ln.amount / 35 < 1000) effQty = ln.amount / 35;
      }
      return { ...li, effQty };
    });
    ln.effItems = effItems;
    for (const li of effItems) {
      if (!lineGroups.has(li.name)) lineGroups.set(li.name, new Map());
      const m = lineGroups.get(li.name);
      m.set(li.note || null, (m.get(li.note || null) || 0) + (li.effQty || 1));
    }
    let lineValidated = effItems.every((li) => li.qty != null);
    if (ln.amount != null) {
      const hasSoup = effItems.some((li) => /蔬菜湯|哈佛/.test(li.name));
      const hasNonSoup = effItems.some((li) => !/蔬菜湯|哈佛/.test(li.name));
      let subtotal = 0, subtotalSoup35 = 0, unitSum = 0, canCheck = true;
      for (const li of effItems) {
        const q = li.effQty || 1;
        const p = priceOf(li.name);
        if (p == null) { canCheck = false; break; }
        subtotal += q * p;
        subtotalSoup35 += /蔬菜湯|哈佛/.test(li.name) ? q * 35 : q * p;
        unitSum += p;
      }
      // 湯＋餐盒共用一行金額時，湯價要看整筆訂單的餐盒數，行內算不準，不驗這行
      if (canCheck && hasSoup && hasNonSoup) canCheck = false;
      if (canCheck && ln.amount !== subtotal && ln.amount !== subtotalSoup35 && ln.amount !== unitSum) {
        perLineOk = false;
        const desc = effItems.map((li) => `${li.name}${li.note ? `（${li.note}）` : ''} ${li.effQty || 1} 個`).join('、');
        const unitDesc = effItems.map((li) => `${li.name} ${priceOf(li.name)} 元`).join('、');
        result.issues.push(`${desc}：您寫 ${ln.amount} 元，但應為 ${subtotal} 元（${unitDesc}）`);
      } else if (canCheck) {
        lineValidated = true;
      }
    }
    if (lineValidated) validatedLines++;
  }
  // ---- 第二階段：抽取結果按（品名＋備註）分組；同組多筆先合併（數量相加）----
  // 注意：比對時用 ALIAS 換算正式品名，但存回的品名維持原樣（收據顯示不變，避免既有測試與客人看到的品名被改掉）。
  const groups = new Map();
  for (const it of result.items) {
    const k = keyOf(it.name, it.note);
    if (groups.has(k)) groups.get(k).qty += it.qty || 0;
    else groups.set(k, { name: it.name, qty: it.qty || 0, note: it.note || null });
  }
  // ---- 第三階段：抽取結果把多行併成一筆時，按原文行拆開 ----
  // 條件：該品項抽取總數＝原文行總數（表示 LLM 是把本則訊息的行併起來，不是跨訊息累積），
  // 且抽取結果的備註都出現在原文行裡（表示是併錯備註，不是「只改數量」的訊息——
  // 例：「一號改成3盒」的加飯不在行裡，絕對不能拆掉）。
  for (const [name, lineMap] of lineGroups) {
    const parsedForName = [...groups.values()].filter((g) => (ALIAS[g.name] || g.name) === name);
    if (!parsedForName.length) continue;
    const parsedTotal = parsedForName.reduce((a, g) => a + (g.qty || 0), 0);
    const lineTotal = [...lineMap.values()].reduce((a, q) => a + q, 0);
    if (parsedTotal !== lineTotal) continue;
    const parsedNotes = parsedForName.map((g) => g.note || null);
    const lineNotes = [...lineMap.keys()];
    const distDiffers = parsedNotes.length !== lineNotes.length ||
      parsedNotes.some((n) => (lineMap.get(n) || 0) !== (parsedForName.find((g) => (g.note || null) === n) || { qty: 0 }).qty);
    if (!distDiffers) continue;
    if (!parsedNotes.every((n) => lineMap.has(n))) continue;
    // 拆開：刪掉該品項舊分組，改用原文行的分組（品名沿用抽取結果的第一筆寫法）
    const displayName = parsedForName[0].name;
    for (const g of parsedForName) groups.delete(keyOf(g.name, g.note));
    for (const [note, q] of lineMap) groups.set(keyOf(displayName, note), { name: displayName, qty: q, note });
  }
  // ---- 第四階段：逐（品名＋備註）分組更正數量／補漏品項 ----
  // 注意：以分組總數更正，不要逐行覆寫——同一分組可能來自多行（例：王先生兩行半飯梅花豬各 1 個，
  // 分組總數是 2；逐行把分組數量設成 1 會把第二行吃掉）。
  // 數量往下修的條件：該品項抽取總數不超過原文行總數（表示抽取結果沒有跨訊息累積的量要保留，
  // 原文行就是全部依據；例：救援把梅花豬半飯 1 個＋原味 2 個併成半飯 2 個，抽取總數 2＜行總數 3，
  // 半飯要往下修成 1、原味另建 2 個）。抽取總數超過行總數時，多出來的可能是跨訊息累積的，只往上補、不往下扣。
  const parsedTotals = new Map();
  for (const g of groups.values()) {
    const fn = ALIAS[g.name] || g.name;
    parsedTotals.set(fn, (parsedTotals.get(fn) || 0) + (g.qty || 0));
  }
  for (const [name, lineMap] of lineGroups) {
    const lineTotal = [...lineMap.values()].reduce((a, q) => a + q, 0);
    // 2026-12-07 修：上限是「原文行總數＋先前訊息累積量」（多輪收集中，LLM 抽取結果本來就會帶著前面訊息的量）。
    const priorQty = priorTotals ? (priorTotals.get(name) || 0) : 0;
    const allowDown = (parsedTotals.get(name) || 0) <= lineTotal + priorQty;
    for (const [note, Q] of lineMap) {
      const k = keyOf(name, note);
      let target = groups.get(k);
      if (!target) {
        // 同名但備註不同：只有一筆同名品項、且數量與本分組總數相符時，才視為同一筆、把備註搬過來
        // （比對時用正式品名換算，例：LLM 寫「嫩煎虱目魚柳」、原文行是「嫩煎台南虱目魚柳」是同一品）。
        // 數量不符時不搬（該筆可能涵蓋別行，例如 LLM 把半飯 1 個＋原味 2 個併成半飯 2 個），改新增一筆。
        const sameName = [...groups.values()].filter((g) => (ALIAS[g.name] || g.name) === name);
        if (sameName.length === 1 && sameName[0].qty === Q) {
          target = sameName[0];
          // 備註處理：分組有備註 → 以分組的為準；
          // 分組沒備註、但該備註出現在本則訊息別行的品項上 → 是放錯位置，拿掉；
          // 分組沒備註、該備註本則訊息沒再出現 → 只是改數量（例：「一號改成3盒」），備註保留。
          const noteElsewhere = target.note && target.note.split('、').some((tn) =>
            lines.some((other) => other.effItems.some((oi) => oi.note && oi.note.split('、').includes(tn))));
          if (note != null || noteElsewhere) {
            groups.delete(keyOf(target.name, target.note));
            target.note = note;
            groups.set(keyOf(target.name, target.note), target);
          }
        }
      }
      if (target) {
        if (target.qty < Q) target.qty = Q; // 原文行說有更多（抽取結果少算了）→ 補上
        else if (target.qty > Q && allowDown) target.qty = Q; // 抽取結果把多行併成一筆多算了 → 按原文行往下修
      } else {
        groups.set(k, { name, qty: Q, note }); // 原文行裡有、抽取結果裡沒有：補進來
      }
    }
  }
  // ---- 第四階段之二：拿掉原文行沒有的幽靈分組（2026-12-07 倩倩事故）----
  // LLM 把「5盒（四盒加飯）」拆成 5 盒加飯＋1 盒原味：抽取總數 6 超過原文行總數 5，
  // 舊版 allowDown 為 false 時不往下修，多出的 1 盒就登記了。
  // 原文行沒有的備註分組不可能是跨訊息累積（累積的量有先前訊息為據、已算進上限）；
  // 超過「原文行總數＋先前累積量」上限的部分一律拿掉。
  for (const [name, lineMap] of lineGroups) {
    const lineTotal = [...lineMap.values()].reduce((a, q) => a + q, 0);
    const cap = lineTotal + (priorTotals ? (priorTotals.get(name) || 0) : 0);
    let parsedTotal = 0;
    for (const g of groups.values()) if ((ALIAS[g.name] || g.name) === name) parsedTotal += g.qty || 0;
    if (parsedTotal <= cap) continue;
    let excess = parsedTotal - cap;
    for (const g of [...groups.values()]) {
      if (excess <= 0) break;
      if ((ALIAS[g.name] || g.name) !== name) continue;
      if (lineMap.has(g.note || null)) continue;
      const cut = Math.min(g.qty || 0, excess);
      g.qty -= cut;
      excess -= cut;
      if (g.qty <= 0) groups.delete(keyOf(g.name, g.note));
    }
  }
  result.items = [...groups.values()];
  result.allLinesValidated = lines.length > 0 && validatedLines === lines.length;
  if (!perLineOk) result.failed = true;
  return result;
}

// 取餐時間正規化（2026-11-24 邱小姐事故）：已成立訂單的取餐時間是具體日期（11/26 11:30），
// 客人後面補一句「後天星期四中午」時，舊版直接用「後天」覆蓋，收據變成「取餐時間：後天」。
// 相對說法若指同一天，保留原本具體寫法；指不同天時，換算成具體日期＋時間。
function normalizePickupTime(newVal, oldVal) {
  if (!newVal) return oldVal || null;
  if (!oldVal) return newVal;
  // 新值已有具體日期（11/26、11月26日）→ 直接採用
  if (/(\d{1,2})\/(\d{1,2})|(\d{1,2})月(\d{1,2})[日號]/.test(newVal)) return newVal;
  const newDate = parsePickupDate(newVal);
  const oldDate = parsePickupDate(oldVal);
  if (newDate === oldDate) return oldVal; // 同一天：保留具體寫法
  // 不同天：換算成具體日期，時間部分沿用新值去掉相對日期字剩下的部分
  const timePart = newVal.replace(/大後天|後天|明天|今天|今日|週[一二三四五六日天]|星期[一二三四五六日天]/g, '').trim();
  const [, m, d] = newDate.split('-').map(Number);
  return `${m}/${d}${timePart ? ` ${timePart}` : ''}`;
}

// LLM 格式跑掉時的最後救援：用正規表示式從訊息抓姓名、電話、外送地址、品項
// 電話正規（2026-10-30 修：舊版不認帶分隔符的手機，客人寫 0937-930160、0937-930-160
// 都抓不到，艾琳就會一直重問電話）：手機 09 開頭 10 碼，- 或空白可出現在數字間；
// 2026-12-07 補：分隔符可出現在任意數字間（例：09-2872-0980 也要認）
// 市話 0X 開頭，可帶分機 #121；2026-11-12 補：無區碼的 7 碼市話＋分機（例：2160121#2232，
// 客人寫「聯絡人電話：2160121#2232」時舊版因無 0 開頭而抓不到，艾琳重問電話）
const PHONE_RE = /09(?:[- ]?\d){8}|0\d[- ]?\d{3,4}[- ]?\d{4}(?:#\d+)?|\d{7}#\d+/;
// 抓到的電話去分隔符存成純數字（分機保留），方便比對與顯示
function normalizePhone(raw) {
  const extM = raw.match(/#\d+$/);
  const ext = extM ? extM[0] : '';
  const base = ext ? raw.slice(0, -ext.length) : raw;
  return base.replace(/\D/g, '') + ext;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 正式品項 → 可在訊息中辨認它的字串（正式名、簡稱、開頭詞）
function itemMatchStrings(formalName) {
  const strs = [formalName];
  for (const [alias, formal] of Object.entries(ALIAS)) {
    if (formal === formalName && !strs.includes(alias)) strs.push(alias);
  }
  const firstToken = formalName.split(' ')[0];
  if (firstToken && firstToken !== formalName && !strs.includes(firstToken)) strs.push(firstToken);
  return strs;
}
// 本次訊息裡有沒有提到這個品項（簡稱也算；單字簡稱不做子字串比對，避免誤判）
// 2026-11-23 修：先經 ALIAS 換成正式品名再比對，否則 LLM 回的簡寫品名（如「嫩煎虱目魚柳」
// 「作弊日一號」）比對不到自己的簡稱，連帶使備註歸屬誤判（倩倩事故：魚柳因客人寫「司目」
// 沒被認成有提到，半飯被搬到壽喜牛丼上）
function itemMentionedInText(formalName, text) {
  const formal = ALIAS[formalName] || formalName;
  return itemMatchStrings(formal).some((s) => (s.length >= 2 ? text.includes(s) : text.trim() === s));
}

function salvage(text) {
  const out = { name: null, phone: null, address: null, items: [] };
  const phoneM = text.match(PHONE_RE);
  if (phoneM) out.phone = normalizePhone(phoneM[0]);
  else {
    // 標籤式電話（例：「聯絡人電話：2160121」）：無區碼、無分機的市話也認，
    // 但只認「電話／手機」標籤後面的數字，避免把統編等數字誤認成電話
    const labelM = text.match(/(?:電話|手機)[：:\s]*([0-9][0-9\- ]{5,}(?:#\d+)?)/);
    if (labelM) out.phone = normalizePhone(labelM[1].trim());
  }
  const nameM = text.match(/(?:訂購人|聯絡人|聯絡者|姓名|稱呼)[：:\s]*([^\s，,。；;]+)/)
    || text.match(new RegExp(`([${SURNAMES}][^\\s，,。；;]{0,3})(先生|小姐|太太|老闆)`));
  if (nameM) out.name = nameM[1] + (nameM[2] || '');
  const addrM = text.match(/(?:外送到|送到|地址[：:\s]*)([^\n，。；;]+)/);
  if (addrM) {
    // 「地址在永華路二段100號明天中午11：40」：開頭的「在」是贅字、後面的日期時間不是地址的一部分
    let a = addrM[1].trim().replace(/^在/, '');
    const cut = a.search(/明天|後天|大後天|今天|今日|週[一二三四五六日天]|\d{1,2}[：:]\d{2}|\d{1,2}點/);
    if (cut > 0) a = a.slice(0, cut).trim();
    out.address = a;
  } else {
    // 沒有關鍵字時：如果某一行像地址（有路/街/號/中心/大樓等）就當地址
    // 2026-12-07 修（慧菁事故根因）：「因為在成大這邊，我們順路過去拿就好」整行
    // 被當成地址，只因為「順路」裡有「路」字，導致自取攔截誤判已有地址而跳過。
    // 自取意圖的行（過去拿／自取／取餐）絕對不是地址；「順路／繞路／走路」的「路」也不是路名。
    const lines = text.split('\n');
    for (const line of lines) {
      const t = line.trim();
      if (t && !PHONE_RE.test(t) && !new RegExp(`^[${SURNAMES}]`).test(t) &&
          !PICKUP_RE.test(t) && !/順路|繞路|走路|帶路|問路|趕路/.test(t) &&
          /(路|街|號|中心|大樓|廣場|園區|醫院|學校|公司|局|署|館|廳|站|府|里|村|鄉|鎮)/.test(t)) {
        out.address = t;
        break;
      }
    }
  }
  // 日期（11/16、11月16日）：即使訊息裡還有品項也要抓，更新取餐時間
  // 2026-11-17 補：相對日期（明天／後天／今天／週X）也要認，否則「明天11:40」只剩 timeStr、
  // 進 salvageResult 時因沒有 dateStr 而被丟掉，艾琳一直重問取餐時間
  const dateM = text.match(/(\d{1,2})\/(\d{1,2})|(\d{1,2})月(\d{1,2})[日號]/);
  if (dateM) out.dateStr = dateM[0];
  else {
    const relM = text.match(/大後天|後天|明天|今天|今日|週[一二三四五六日天]/);
    if (relM) out.dateStr = relM[0];
  }
  // 時刻（11:50）：日期後面若有寫時間也一起抓，摘要才不會只剩日期
  const timeM = text.match(/(\d{1,2})[：:](\d{2})/);
  if (timeM) out.timeStr = timeM[0];
  const aliases = Object.keys(ALIAS).sort((a, b) => b.length - a.length);
  // 第一輪：數量在前、品名在後（例：「2個雞胸」）。2026-11-12 修：數量與品名限同一行，
  // 舊版 \s* 會跨行，把上一行的數量配到下一行品名（例：「*1\n嫩煎虱目魚柳$135*2」誤抓魚柳 x1）
  // 2026-12-07 修（慧菁事故）：編號「2.泰式低脂打拋豬 x5」的「2.」被當成數量 2（正確是 x5），
  // 品名開頭不可能是「.」或「、」，把它們排除，編號就不會被誤認成數量
  const itemRe = /([0-9一二兩三四五六七八九十]+)[ \t]*個?[ \t]*([^\d\s，,。；;、.]+)/g;
  let m;
  while ((m = itemRe.exec(text)) !== null) {
    const qty = toQty(m[1]);
    if (!(qty > 0 && qty < 1000)) continue;
    const raw = m[2];
    // 單字簡稱（如「魚」）只接受完全相符，避免誤判
    const hit = aliases.find((a) => (a.length >= 2 && raw.includes(a)) || (a.length === 1 && raw === a));
    if (hit) out.items.push({ name: ALIAS[hit], qty });
  }
  // 第二輪：品項在前、數量在後（例：「海南雞腿排6盒」「虱目魚柳 x1」「作弊日一號 x4」），第一輪抓不到這種寫法。
  // 2026-11-12 補：品名後可能接殘字（柳／肉）、價格（$150 或 135）、再接 *數量（例：「海南雞腿排$150*2」
  // 「泰式低脂打拋豬肉135*1」），舊版只認品名後直接接數量，會抓不到
  // 2026-11-23 補（倩倩事故）：品名與數量之間常有「餐盒／丼」（例：「嫩煎司目魚柳餐盒1盒」
  // 「壽喜牛肉丼2盒」），舊版 (?:柳|肉)? 只容一個殘字，丼／餐盒一出現就抓不到數量，
  // 救援會整品漏掉；改容 0–3 個「柳肉丼餐盒」殘字，數量仍須緊接在後才認，不放寬誤判
  const foundNames = new Set(out.items.map((i) => i.name));
  for (const a of aliases) {
    if (a.length < 2) continue;
    const re2 = new RegExp(`${escapeRegExp(a)}[柳肉丼餐盒]{0,3}(?:\\$?\\d+\\s*[xX×\\*]\\s*)?\\s*[xX×\\*個]?\\s*([0-9一二兩三四五六七八九十]+)\\s*[盒個份]?`, 'g');
    let m2;
    while ((m2 = re2.exec(text)) !== null) {
      const qty = toQty(m2[1]);
      const formal = ALIAS[a];
      if (qty > 0 && qty < 1000 && !foundNames.has(formal)) {
        out.items.push({ name: formal, qty });
        foundNames.add(formal);
      }
    }
  }
  // 第三輪（2026-11-17 補：團體訂單每行一人一品項，例：「詮：韓式醬烤梅花豬$135✅」）：
  // 這種行沒有明確數量，每行就是 1 個；同一行用頓號列兩個品項（例：「榮：韓式醬烤梅花豬、
  // 海南雞腿排（半飯）$285」）就是 2 個。只處理第一、二輪沒抓到的行（有明確數量的行已
  // 處理，不重複計）。每行需有價格（$NNN 或 NNN元）才認，避免把提問（例：「雙拼是什麼？」）
  // 誤當成點餐。備註直接掛在該行的品項上，並按（品名＋備註）彙整，半飯的數量才不會被併進
  // 沒備註的裡面（例：梅花豬 x2（半飯）＋梅花豬 x2，而不是 x4（半飯））。
  const priceRe = /\$\s*\d+|\d+\s*元/;
  const preRound3 = [...out.items]; // 第一、二輪抓到的品項（第三輪不重算這些行）
  for (const line of text.split('\n')) {
    if (!priceRe.test(line)) continue;
    if (preRound3.some((it) => itemMentionedInText(it.name, line))) continue;
    for (const seg of line.split(/[、，；]/)) {
      // 找最左邊的品項（同位置取最長的別名）；雙拼行括號裡的主菜不是另外的品項，
      // 因為最左邊的是「雙拼」，括號裡的雞腿排／梅花豬排在後面，不會被算進去
      let best = null; // {alias, idx}
      for (const a of aliases) {
        if (a.length < 2) continue;
        const idx = seg.indexOf(a);
        if (idx < 0) continue;
        if (!best || idx < best.idx || (idx === best.idx && a.length > best.alias.length)) best = { alias: a, idx };
      }
      if (!best) continue;
      // 該段需有價格，或是「名字：品項」的開頭（例：頓號第一段「榮：韓式醬烤梅花豬」靠名字開頭認，
      // 第二段「海南雞腿排（半飯）$285」靠價格認）
      const segHasPrice = priceRe.test(seg);
      const segHasNamePrefix = /^[^：:]{1,4}[：:]/.test(seg.trim());
      if (!segHasPrice && !segHasNamePrefix) continue;
      const formal = ALIAS[best.alias];
      const segNotes = [...seg.matchAll(new RegExp(NOTE_KW_RE.source, 'g'))].map((m) => m[0]);
      const note = segNotes.length ? segNotes.join('、') : null;
      const key = formal + '|' + (note || '');
      const existing = out.items.find((it) => (it.name + '|' + (it.note || '')) === key);
      if (existing) existing.qty += 1;
      else out.items.push({ name: formal, qty: 1, note });
    }
  }
  // 品項按訊息出現順序排列（編號括號備註「（1少飯）」是按這個順序指品項）
  out.items.sort((a, b) => {
    const pos = (name) => {
      let best = Infinity;
      for (const s of itemMatchStrings(name)) {
        const i = text.indexOf(s);
        if (i >= 0 && i < best) best = i;
      }
      return best;
    };
    return pos(a.name) - pos(b.name);
  });
  // 整筆備註（半飯、少飯、加飯、換地瓜、換菜等）＋整筆共同要求（不要筷子、不要袋子等）：
  // 備註要歸屬到品項（同一行提到品項＋備註關鍵字時，備註歸那個品項；「（1少飯）」這種
  // 編號括號是指第幾個品項的備註）；歸屬不了的才放整筆，絕對不要漏掉客人說過的要求
  const lines = text.split('\n');
  const noteHits = new Set();
  const appendNote = (item, notes) => {
    for (const n of notes) {
      if (!n) continue;
      const parts = String(item.note || '').split('、').map((s) => s.trim()).filter(Boolean);
      if (!parts.includes(n)) parts.push(n);
      item.note = parts.join('、');
    }
  };
  for (const line of lines) {
    const lineNotes = [...line.matchAll(new RegExp(NOTE_KW_RE.source, 'g'))].map((m) => m[0]);
    if (!lineNotes.length) continue;
    const hitItems = out.items.filter((it) => itemMentionedInText(it.name, line));
    if (hitItems.length === 1) {
      appendNote(hitItems[0], lineNotes);
    } else if (hitItems.length > 1) {
      // 多品項同行：已掛在某品項上的備註不再放整筆（第三輪已按行歸屬，避免重複）；
      // 括號緊貼某品項的備註（例：「海南雞腿排（半飯）」）歸那個品項，
      // 其餘才放整筆（例：「雞胸、梅花豬都少飯」兩品都適用，不歸單一品項）
      for (const n of lineNotes) {
        if (hitItems.some((it) => (it.note || '').split('、').includes(n))) continue;
        const noteIdx = line.indexOf(n);
        let attached = false;
        for (const it of hitItems) {
          for (const s of itemMatchStrings(it.name)) {
            const pos = line.lastIndexOf(s, noteIdx);
            if (pos < 0) continue;
            const between = line.slice(pos + s.length, noteIdx);
            if (/^[（(]*$/.test(between)) { appendNote(it, [n]); attached = true; break; }
          }
          if (attached) break;
        }
        if (!attached) noteHits.add(n);
      }
    } else {
      lineNotes.forEach((n) => noteHits.add(n));
    }
  }
  // 編號括號備註（例：「（1少飯不要青蔥醬）」＝第 1 個品項的備註，順序按品項在訊息裡出現的先後）
  for (const line of lines) {
    const pm = line.trim().match(/^[\(（]\s*(\d+)\s*([^\)）]*)[\)）]$/);
    if (!pm) continue;
    const idx = parseInt(pm[1], 10) - 1;
    const innerNotes = [...pm[2].matchAll(new RegExp(NOTE_KW_RE.source, 'g'))].map((m) => m[0]);
    if (innerNotes.length && out.items[idx]) {
      appendNote(out.items[idx], innerNotes);
      innerNotes.forEach((n) => noteHits.delete(n));
    }
  }
  // 整筆共同要求（不要筷子、不要袋子、錢放守衛室、便當交給守衛等）
  for (const m of text.matchAll(new RegExp(GLOBAL_KW_RE.source, 'g'))) noteHits.add(m[0].trim());
  // 【】括號裡的整筆指示（例：【車子可以停在弘道樓前，進校門時向傳達室說明要外送到教務處即可】）：
  // 客人特地用括號框起來就是要店裡注意，整段收進整筆備註；太短的（如【作弊日特餐】）只是標題，不收。
  for (const m of text.matchAll(/【([^】]{7,})】/g)) noteHits.add(m[1].trim());
  if (noteHits.size) out.generalNote = [...noteHits].join('、');
  // 客人自算的總數量／總金額（例：「共5個690元」「共 8 個餐盒，1055元」）：只認「共 N 個 M 元」與
  // 「總共／合計／一共／總計 M 元」寫法；總數後面若接「人／位／名」是指人數不是盒數，不認
  // （例：「我們共 8 個人」不是 8 個餐盒）。
  const countM = text.match(/(?:總共|共)\s*([0-9]+|[一二兩三四五六七八九十]+)\s*[個盒份](?![人位名])/);
  if (countM) out.customer_count = cnToNum(countM[1]);
  const totalM = text.match(/共\s*\d+\s*[個盒份]\s*(?:餐盒)?[，,、\s]*\$?\s*(\d+)\s*元/) || text.match(/(?:總共|合計|一共|總計)\s*\$?\s*(\d+)\s*元/) || text.match(/共\s*\$(\d+)/) || text.match(/共\s*(\d+)\s*元/);
  if (totalM) out.customer_total = parseInt(totalM[1], 10);
  return out;
}

// LLM 格式跑掉時的救援：把抓到的資訊併入訂單，盡量完成流程
function salvageResult(text, order) {
  const s = salvage(text);
  // 純時間／日期回答（例：「10/20中午11點」「明天下午2點」）：當作取餐時間
  const isTimeOnly = !s.name && !s.phone && !s.address && !s.items.length &&
    /(\d\s*[點:：]|\/|明天|後天|大後天|週[一二三四五六日天])/.test(text);

  // 還沒有進行中的訂單也照樣救援（2026-10-22 修：舊版在這裡直接放棄，
  // 客人第一則訊息格式複雜時就會一路「沒聽清楚」到底）
  if (!order) order = { items: [], status: 'collecting' };

  // 已成立的訂單：依品名合併修改（2026-11-17），不整單替換、不重出確認摘要
  if (order.status === 'confirmed') {
    const fields = { items: s.items.length ? s.items : null, generalNote: s.generalNote || null, pickup_time: null, address: s.address || null, phone: s.phone || null };
    if (s.dateStr) fields.pickup_time = s.dateStr + (s.timeStr ? ` ${s.timeStr}` : '');
    let updated = mergeOrderChange(order, fields, text);
    if (s.customer_total != null) { order.customer_total = s.customer_total; updated = true; }
    if (s.customer_count != null) { order.customer_count = s.customer_count; updated = true; }
    // 備註歸屬修正（例：「只有泰式打拋豬少飯」→ 少飯掛打拋豬，不放整筆）
    if (order.generalNote) order.generalNote = moveItemNoteToItem(order, text);
    return { reply: updated ? null : '收到！', order, customer_note: null };
  }

  let updated = false;
  if (s.items.length) { order.items = s.items; updated = true; }
  if (s.name) { order.name = s.name; updated = true; }
  if (s.phone) { order.phone = s.phone; updated = true; }
  // 客人補了地址 → 這筆改走外送（自取標記取消）
  if (s.address) { order.address = s.address; order.delivery_type = 'delivery'; updated = true; }
  if (s.generalNote) { order.generalNote = s.generalNote; updated = true; }
  if (s.customer_total != null) { order.customer_total = s.customer_total; updated = true; }
  if (s.customer_count != null) { order.customer_count = s.customer_count; updated = true; }
  if (isTimeOnly && !order.pickup_time) { order.pickup_time = text.trim(); updated = true; }
  // 抓到日期（如 11/16）：併入取餐時間
  if (s.dateStr) {
    // 舊取餐時間只有在新訊息沒帶時間時才把「時間部分」併進來（例：前面說「中午12點」、
    // 現在說「11/16」→「11/16 中午12點」）；舊值裡的日期字（明天／週三）要去掉，
    // 否則會變成「11/20 明天 11:00」這種重複
    let timePart = '';
    if (!s.timeStr && order.pickup_time && !/\d+\/\d+/.test(order.pickup_time)) {
      const t = order.pickup_time.replace(/^(明天|後天|大後天|今天|今日|週[一二三四五六日天])\s*/, '').trim();
      if (t) timePart = ` ${t}`;
    }
    const clockPart = s.timeStr && !`${s.dateStr}${timePart}`.includes(s.timeStr) ? ` ${s.timeStr}` : '';
    const newPickup = `${s.dateStr}${timePart}${clockPart}`.trim();
    if (order.pickup_time !== newPickup) { order.pickup_time = newPickup; updated = true; }
  }

  if (!updated) {
    // 救援也抓不到任何東西：不要再回「沒聽清楚」，交給 handler 轉交老闆接手
    return { escalate: true };
  }

  // 品項＋姓名＋電話都有了 → 給訂單摘要請客人確認；自取單不用外送地址
  // （2026-12-07 老闆指示：自取由 LINE 直接登記）
  const needAddress = order.delivery_type !== 'pickup';
  if (order.name && order.phone && order.items && order.items.length && (!needAddress || order.address)) {
    return { reply: orderSummary(order), order: { ...order, status: 'confirming' }, customer_note: null };
  }
  // 還缺資料 → 問缺的
  const missing = [];
  if (!order.items || !order.items.length) missing.push('餐點品項');
  if (!order.pickup_time) missing.push('取餐時間');
  if (!order.name) missing.push('稱呼');
  if (!order.phone) missing.push('電話');
  if (needAddress && !order.address) missing.push('外送地址');
  return {
    reply: `好的，記下了。再麻煩提供${missing.join('、')}，我們好為您完成預訂，謝謝！`,
    order: { ...order, status: 'collecting' },
    customer_note: null,
  };
}

// 艾琳處理不了時轉交老闆（2026-10-22 老闆指示）：停止回覆該客人（噤聲 1 小時，同手動接管），
// 並把客人訊息推播到老闆私人 LINE，由老闆親自接手
async function escalateToBoss(userId, text, reason) {
  pausedUsers.set(userId, Date.now() + 60 * 60 * 1000);
  if (!BOSS_USER_ID) return;
  let who = '客人';
  try {
    const p = await db.getProfile(userId);
    if (p && (p.name || p.phone)) who = `${p.name || '未留名'}${p.phone ? ' ' + p.phone : ''}`;
  } catch (e) {}
  const msg = ['【艾琳需要你接手】', `客人：${who}`, `原因：${reason}`, `客人訊息：${text}`].join('\n');
  try {
    await linePush(BOSS_USER_ID, [msg]);
  } catch (e) {
    console.error('[escalate push]', e.message);
  }
}

async function handleMessage(event) {
  const userId = event.source.userId;
  const text = (event.message.text || '').trim();
  if (!text) return;

  // 老闆指令（只認 BOSS_USER_ID）
  if (BOSS_USER_ID && userId === BOSS_USER_ID) {
    if (/^(暫停全部|全部暫停)$/.test(text)) {
      manualPaused = true;
      pauseUntil = Date.now() + 60 * 60 * 1000;
      await lineReply(event.replyToken, ['收到，這 1 小時我不會回任何客人。輸入「恢復」可提早回來。']);
      return;
    }
    if (/^(暫停|接管|手動)$/.test(text)) {
      // 只對最近一位客人噤聲
      if (lastCustomer) {
        pausedUsers.set(lastCustomer, Date.now() + 60 * 60 * 1000);
        let who = '最近一位客人';
        try {
          const p = await db.getProfile(lastCustomer);
          if (p && (p.name || p.phone)) who = `${p.name || '未留名'}${p.phone ? ' ' + p.phone : ''}`;
        } catch (e) {}
        await lineReply(event.replyToken, [`已對「${who}」噤聲 1 小時，其他客人我照常回。輸入「恢復」可提早回來。`]);
      } else {
        await lineReply(event.replyToken, ['目前沒有客人在聊天，不用暫停。']);
      }
      return;
    }
    if (/^(恢復|繼續|自動)$/.test(text)) {
      manualPaused = false;
      pausedUsers.clear();
      await lineReply(event.replyToken, ['我回來了，自動回覆已全部恢復。']);
      return;
    }
    // 老闆的其他訊息照常當測試處理
  }

  // 記錄最近一位客人（老闆本人不算）
  if (!BOSS_USER_ID || userId !== BOSS_USER_ID) {
    lastCustomer = userId;
  }

  // 檢查是否被噤聲（單一或全部）
  const now = Date.now();
  const singleExpiry = pausedUsers.get(userId) || 0;
  if (singleExpiry && now > singleExpiry) pausedUsers.delete(userId); // 逾時清除
  const isSinglePaused = pausedUsers.has(userId);
  if (manualPaused && now > pauseUntil) manualPaused = false; // 全部暫停逾時自動恢復

  if (manualPaused || isSinglePaused) {
    // 靜默：訊息照樣存檔（老闆可在試算表看到），不回覆
    const session = await db.getSession(userId);
    session.history.push({ role: 'user', content: text });
    session.history = session.history.slice(-MAX_HISTORY);
    await db.saveSession(userId);
    return;
  }

  const session = await db.getSession(userId);
  session.history.push({ role: 'user', content: text });
  session.history = session.history.slice(-MAX_HISTORY);

  // 已成立訂單過期清理：取餐日已過的確認單不再保留，避免新訊息被誤當成舊單修改
  if (session.order && session.order.status === 'confirmed' && session.order.pickup_time) {
    if (parsePickupDate(session.order.pickup_time) < taiwanToday()) session.order = null;
  }

  // 快照：成立後修改要比對用（要在 LLM／救援改動 session.order 之前快照）
  const prevOrder = session.order ? JSON.parse(JSON.stringify(session.order)) : null;

  // 自取標記（程式碼擋下，不靠 prompt）：進行中的訂單或本則訊息已有品項，
  // 且客人說要自取、又沒有外送地址 → 這筆就是自取單：標記後繼續正常流程，
  // 不問外送地址（2026-12-07 老闆指示，慧菁事故）；有外送地址時不標記（那是外送單）。
  // 沒品項的純提問（例：「可以自取嗎？」）交給 LLM 回答。
  if (!BOSS_USER_ID || userId !== BOSS_USER_ID) {
    const salv = salvage(text);
    const hasOrderIntent = (session.order && session.order.items && session.order.items.length) || salv.items.length;
    const hasAddress = (session.order && session.order.address) || salv.address;
    if (hasOrderIntent && !hasAddress && PICKUP_RE.test(text)) {
      if (!session.order) session.order = { items: salv.items.length ? salv.items : [], status: 'collecting' };
      session.order.delivery_type = 'pickup';
    }
  }

  // 老客人：把檔案摘要塞給 LLM，讓艾琳認得人
  let profileLine = '';
  try {
    const p = await db.getProfile(userId);
    if (p && (p.name || p.orderCount !== '0')) {
      profileLine = `【老客人檔案】${p.name ? p.name : '（未留名）'}，來過 ${p.orderCount} 次${p.lastOrder ? `，上次點了：${p.lastOrder}` : ''}${p.note ? `，喜好/忌口：${p.note}` : ''}。自然地認出他（例：「還是跟上次一樣嗎？」），不要生硬背誦。`;
    }
  } catch (e) {
    console.error('[profile]', e.message);
  }

  let result;
  try {
    result = await chat(session.history, profileLine);
  } catch (e) {
    console.error('[llm]', e.message);
    await lineReply(event.replyToken, ['不好意思，系統剛剛恍神了一下，可以再說一次嗎？']);
    session.history.pop();
    await db.saveSession(userId);
    return;
  }

  // LLM 兩次格式都跑掉：用正規表示式救援，盡量把訂單完成，不跟客人說沒聽清楚
  if (result.parseFailed) {
    console.error('[salvage] regex rescue for:', text.slice(0, 60));
    result = salvageResult(text, session.order);
    // 救援只看當則訊息：若仍缺姓名／電話／地址，從對話歷史往回找補上
    // （客人前面留過、現在只說「電話已有提供」時，不再重問）
    const ord = result.order || session.order;
    if (ord && (!ord.phone || !ord.name || !ord.address)) {
      const hist = session.history.slice(0, -1).filter((h) => h.role === 'user').map((h) => h.content).reverse();
      for (const old of hist) {
        const s = salvage(old);
        if (!ord.phone && s.phone) ord.phone = s.phone;
        if (!ord.name && s.name) ord.name = s.name;
        if (!ord.address && s.address) ord.address = s.address;
        if (ord.phone && ord.name && ord.address) break;
      }
      // 補齊後重新結算一次（原本的回覆可能是補齊前的缺件提問）
      // 自取單不用外送地址（2026-12-07 老闆指示）
      if (ord.items && ord.items.length && ord.name && ord.phone && (ord.delivery_type === 'pickup' || ord.address)) {
        result = { reply: orderSummary(ord), order: { ...ord, status: 'confirming' }, customer_note: null };
      } else if (ord.items?.length || ord.name || ord.phone || ord.address || ord.pickup_time) {
        const missing = [];
        if (!ord.items || !ord.items.length) missing.push('餐點品項');
        if (!ord.pickup_time) missing.push('取餐時間');
        if (!ord.name) missing.push('稱呼');
        if (!ord.phone) missing.push('電話');
        if (ord.delivery_type !== 'pickup' && !ord.address) missing.push('外送地址');
        result = { reply: `好的，記下了。再麻煩提供${missing.join('、')}，我們好為您完成預訂，謝謝！`, order: { ...ord, status: 'collecting' }, customer_note: null };
      }
    }
    if (result.escalate) {
      // 救援也抓不到東西：停止回覆，轉交老闆接手
      await escalateToBoss(userId, text, '艾琳聽不懂這則訊息（解析失敗、救援也抓不到資料），已停止回覆');
      session.history.push({ role: 'assistant', content: '（系統註記：此對話已轉交老闆親自接手，艾琳暫停回覆 1 小時）' });
      await db.saveSession(userId);
      return;
    }
  }

  // LLM 自評無法回答（問題不在知識庫、無法確定答案）：停止回覆，轉交老闆
  if (result.need_human) {
    await escalateToBoss(userId, text, '客人問的問題艾琳無法回答，已停止回覆');
    session.history.push({ role: 'assistant', content: '（系統註記：此對話已轉交老闆親自接手，艾琳暫停回覆 1 小時）' });
    await db.saveSession(userId);
    return;
  }

  // === 訂單狀態機（程式碼主導，不再信任 LLM 的 status）===
  // LLM 只負責：reply 口氣 ＋ 抽取欄位（品項/時間/姓名/電話/地址）
  const fields = result.order || {};

  // === 新訂單防呆（2026-11-08 修：鈞鋒公司 11/10 新單誤觸作弊日攔截）===
  // 事故：客人 10/28 的舊單（作弊日一號 x4，未確認）殘留在 session.order，
  // 11/08 新下 11/10 海南雞腿排 x6，LLM 把歷史舊品項帶進新單（或沒抽到品項），
  // 作弊日檢查誤用舊品項擋單，艾琳回了錯誤的作弊日訊息。
  // 三道防線：(1) 剔除 LLM 抄來的歷史舊品項；(2) LLM 沒抽到品項時用正規救援補；
  // (3) 新日期＋完整新單時，清掉殘留舊單。
  const salvNow = salvage(text);
  // (1) 本次訊息有明確品項、且客人沒說「跟上次一樣」時，LLM 抽出的某品項若在本次訊息
  // 完全沒提到、卻在上次未完成的訂單裡 → 視為抄歷史，剔除；不在上次訂單裡的品項一律
  // 保留（避免 LLM 品名簡寫、如紅茶→復刻紅茶，被誤殺）。全被剔除時改用正規救援的品項。
  const SAME_AS_LAST_RE = /跟上次一樣|和上次一樣|跟上次的|照上次|老樣子|一樣就好|跟之前一樣/;
  if (!SAME_AS_LAST_RE.test(text) && salvNow.items.length && fields.items && fields.items.length) {
    const prevNames = new Set(((session.order && session.order.items) || []).map((i) => i.name));
    const kept = fields.items.filter((i) => itemMentionedInText(i.name, text) || !prevNames.has(i.name));
    fields.items = kept.length ? kept : salvNow.items;
  }
  // (2) LLM 沒抽到品項、但訊息裡明明有品項時，用正規救援補上，避免整筆訂單憑空消失
  if ((!fields.items || !fields.items.length) && salvNow.items.length) {
    fields.items = salvNow.items;
    if (!fields.pickup_time && salvNow.dateStr) fields.pickup_time = salvNow.dateStr + (salvNow.timeStr ? ` ${salvNow.timeStr}` : '');
    if (!fields.name && salvNow.name) fields.name = salvNow.name;
    if (!fields.phone && salvNow.phone) fields.phone = salvNow.phone;
    if (!fields.address && salvNow.address) fields.address = salvNow.address;
    if (!fields.generalNote && salvNow.generalNote) fields.generalNote = salvNow.generalNote;
  }
  // 救援補充（不論 LLM 有沒有抽到品項）：客人自算的總額／總數量、整筆備註。
  // 2026-11-24 修（邱小姐事故）：客人寫的總數是原文白紙黑字，救援用正則直接抓，比 LLM
  // 自己算的可靠——實戰中 LLM 把「共 8 個餐盒，1055元」算成 6 個／785 元，導致金額
  // 更正提醒完全沒跳出來；救援有抓到時一律以救援的為準，LLM 的只當備援。
  if (salvNow.customer_total != null) fields.customer_total = salvNow.customer_total;
  if (salvNow.customer_count != null) fields.customer_count = salvNow.customer_count;
  if (salvNow.generalNote) {
    // 2026-11-24 修（邱小姐事故）：LLM 常只抓到部分整筆備註（實戰只寫「不要餐具」，
    // 漏了「不用收據」與【】停車指示），救援的整筆備註要合併進來（已有的不重複；
    // 【】指示整段保留，不拆散）。
    if (!fields.generalNote) fields.generalNote = salvNow.generalNote;
    else {
      const add = salvNow.generalNote.split('、').map((p) => p.trim()).filter((p) => p && !fields.generalNote.includes(p));
      if (add.length) fields.generalNote = `${fields.generalNote}、${add.join('、')}`;
    }
  }

  // === 數量／金額硬驗證（2026-11-24 邱小姐事故）===
  // LLM 或救援抽出的品項數量，一律用客人原文逐行核對、更正；逐行金額算不攏時不要登記，
  // 先問客人、同時通知老闆，絕對不要把錯的數量／金額登記成立。
  // validationAllLinesValidated：本則訊息每一行都有金額且都對得上，後面的總數驗證才信任逐行結果。
  let validationAllLinesValidated = false;
  if (fields.items && fields.items.length) {
    // 2026-12-07 補（倩倩事故）：跨訊息累積的量只認「還在收集中、同一天」的進行中訂單，
    // 讓核對知道抽取總數裡有多少是之前訊息累積的、多少是本則訊息憑空多出來的。
    const priorTotals = new Map();
    const _po = session.order;
    if (_po && _po.status !== 'confirmed' && _po.items) {
      const _msgDate = fields.pickup_time ? parsePickupDate(fields.pickup_time) : null;
      const _ordDate = _po.pickup_time ? parsePickupDate(_po.pickup_time) : null;
      if (!_msgDate || !_ordDate || _msgDate === _ordDate) {
        for (const _it of _po.items) {
          const _fn = ALIAS[_it.name] || _it.name;
          priorTotals.set(_fn, (priorTotals.get(_fn) || 0) + (_it.qty || 0));
        }
      }
    }
    const validation = reconcileItemsWithText(text, fields.items, priorTotals);
    validationAllLinesValidated = validation.allLinesValidated;
    if (validation.failed) {
      const who = fields.name || (session.order && session.order.name) || '';
      const when = fields.pickup_time || (session.order && session.order.pickup_time) || '';
      const clar = `不好意思，我這邊算的數量／金額跟您寫的不太一樣，想跟您確認一下再登記：\n${validation.issues.map((s) => `• ${s}`).join('\n')}\n麻煩您確認一下，謝謝！`;
      if (BOSS_USER_ID) {
        try {
          await linePush(BOSS_USER_ID, [`【數量／金額待確認】${who ? ` ${who}` : ''}${when ? `（${when}）` : ''}\n${validation.issues.join('；')}\n客人原文：${text.slice(0, 300)}`]);
        } catch (e) { console.error('[push boss]', e.message); }
      }
      // 品項先不合併（算不攏），但姓名／電話／地址／時間等其他資料先留著（還沒有成立訂單時），
      // 客人確認數字後不用重講一遍。
      if (!session.order || session.order.status !== 'confirmed') {
        if (!session.order) session.order = { items: [], status: 'collecting' };
        if (fields.name) session.order.name = fields.name;
        if (fields.phone) session.order.phone = normalizePhone(fields.phone);
        if (fields.address) session.order.address = fields.address;
        if (fields.pickup_time) {
          const nt = normalizePickupTime(fields.pickup_time, session.order.pickup_time);
          if (nt) session.order.pickup_time = nt;
        }
        if (fields.generalNote) session.order.generalNote = mergeGeneralNote(session.order.generalNote, fields.generalNote);
        if (fields.customer_total != null) session.order.customer_total = fields.customer_total;
        if (fields.customer_count != null) session.order.customer_count = fields.customer_count;
      }
      session.history.push({ role: 'assistant', content: clar });
      await db.saveSession(userId);
      await lineReply(event.replyToken, [clar]);
      return;
    }
    if (validation.items) fields.items = validation.items;
  }
  // (3) 新訂單偵測：本次訊息的取餐日期與進行中訂單不同、且內容像一筆完整新單
  // （有品項，或姓名＋電話＋地址齊全）→ 先清掉殘留舊單，後面的檢查才不會拿舊品項擋新單。
  // 單純改日期（「改到 11/10」）不算新單，舊單保留、多輪訂餐的作弊日檢查照常運作。
  // 2026-11-17 補：訊息裡沒寫日期時不算「不同日期」（例：「只有泰式打拋豬少飯」是改已成立
  // 訂單的備註，不是新單；舊版 parsePickupDate 沒日期會回今天，誤判成不同日期而清掉已成立的單）
  const hasDateInMsg = fields.pickup_time || /明天|後天|大後天|今天|今日|週[一二三四五六日天]|(\d{1,2})\/(\d{1,2})|(\d{1,2})月(\d{1,2})[日號]/.test(text);
  const msgDate = hasDateInMsg ? parsePickupDate(fields.pickup_time || text) : null;
  const oldDate = session.order && session.order.pickup_time ? parsePickupDate(session.order.pickup_time) : null;
  const looksLikeFreshOrder = (fields.items && fields.items.length) ||
    (fields.name && fields.phone && fields.address);
  if (oldDate && msgDate && msgDate !== oldDate && looksLikeFreshOrder) {
    console.log('[new-order] reset stale session order:', JSON.stringify(session.order));
    session.order = null;
  }

  // 作弊日營業日檢查（程式碼擋下，不靠 prompt）
  const cheatErr = checkCheatDay(fields.items || (session.order && session.order.items), fields.pickup_time || (session.order && session.order.pickup_time));
  if (cheatErr) {
    session.history.push({ role: 'assistant', content: cheatErr });
    await db.saveSession(userId);
    await lineReply(event.replyToken, [cheatErr]);
    return;
  }

  // 國定假日公休檢查：取餐日是假日就擋下（只在有訂單意圖時檢查，純問問題交給 LLM 回答）
  const holidayPickup = fields.pickup_time || (session.order && session.order.pickup_time);
  const hasOrderIntent = (fields.items && fields.items.length) || session.order;
  if (hasOrderIntent) {
    const holidayErr = checkHoliday(holidayPickup);
    if (holidayErr) {
      session.history.push({ role: 'assistant', content: holidayErr });
      await db.saveSession(userId);
      await lineReply(event.replyToken, [holidayErr]);
      return;
    }
  }

  // 當日外送攔截（2026-10-21 老闆指示）：當天要外送 → 表明 AI 身分，請客人打電話由專人服務，LINE 不登記
  const deliveryAddress = fields.address || (session.order && session.order.address);
  const deliveryTime = fields.pickup_time || (session.order && session.order.pickup_time);
  const deliveryItems = (fields.items && fields.items.length) || (session.order && session.order.items && session.order.items.length);
  if (deliveryAddress && deliveryItems && isTodayPickup(deliveryTime)) {
    const msg = '先跟您說明一下，我是穀雨的 AI 輔助點餐小幫手艾琳 😊 當日外送需要專人幫您確認安排，再麻煩您直接撥打 06-2650156，會有專人為您服務喔！如果是明天之後的外送預訂，我可以先幫您登記。';
    session.history.push({ role: 'assistant', content: msg });
    await db.saveSession(userId);
    await lineReply(event.replyToken, [msg]);
    return;
  }

  // 合併欄位到進行中的訂單
  let order = session.order;
  if (!order && fields.items && fields.items.length) {
    order = { items: fields.items, status: 'collecting' };
  }
  if (order) {
    if (order.status === 'confirmed') {
      // 已成立的訂單：依品名合併修改，不整單替換（避免只改備註時丟掉其他品項）
      mergeOrderChange(order, fields, text);
      if (fields.customer_total != null) order.customer_total = fields.customer_total;
      if (fields.customer_count != null) order.customer_count = fields.customer_count;
    } else {
      if (fields.items && fields.items.length) order.items = fields.items;
      if (fields.pickup_time) {
        const nt = normalizePickupTime(fields.pickup_time, order.pickup_time);
        if (nt) order.pickup_time = nt;
      }
      if (fields.name) order.name = fields.name;
      if (fields.phone) order.phone = normalizePhone(fields.phone);
      // 客人補了地址 → 這筆改走外送（自取標記取消）
      if (fields.address) { order.address = fields.address; order.delivery_type = 'delivery'; }
      if (fields.generalNote) order.generalNote = mergeGeneralNote(order.generalNote, fields.generalNote);
      if (fields.customer_total != null) order.customer_total = fields.customer_total;
      if (fields.customer_count != null) order.customer_count = fields.customer_count;
    }
    // 備註歸屬修正：整筆備註裡若是某品項的備註，且訊息只提到該品項，改掛到品項上
    order.generalNote = moveItemNoteToItem(order, text);
  }

  let replyText = result.reply || '收到！';
  let justFinalized = false; // 本則訊息剛成立（要寫檔＋推播老闆）
  let justModified = false; // 本則訊息剛修改已成立的訂單（只推播老闆，不重複寫檔）

  const isComplete = (o) => o && o.items && o.items.length && o.name && o.phone && o.pickup_time && (o.address || o.delivery_type === 'pickup');

  // --- 取消整筆（2026-11-17：客人說取消時，不要把訂單成立）---
  if (order && /^(取消|不要了)$|整筆取消|取消訂單|取消這筆|這筆不要|訂單不要|先不要[了]?$|不要這筆|整單取消/.test(text)) {
    const wasConfirmed = order.status === 'confirmed';
    session.order = null;
    replyText = '好的，已經幫您取消這筆訂單囉！有需要再跟我說喔！';
    if (wasConfirmed && BOSS_USER_ID) {
      const po = prevOrder || order || {};
      try {
        await linePush(BOSS_USER_ID, [`【訂單取消】\n${po.name || ''} ${po.pickup_time || ''} 的訂單客人取消了，請留意。`]);
      } catch (e) { console.error('[push boss]', e.message); }
    }
    order = null;
  }
  // --- 已成立訂單的後續修改 ---
  else if (order && order.status === 'confirmed') {
    if (orderChanged(prevOrder, order)) {
      // 2026-12-07 修（倩倩事故）：客人本則訊息有寫總數／總額，但合併後的品項對不上時
      // （例：客人說「總共七份」，合併後卻剩 2 個），不要發「訂單已更新」收據；
      // 先問客人確認、同時通知老闆，訂單恢復成改動前的內容，不要把算錯的合併結果留下來。
      // 只認本則訊息原文的總數／總額（正規救援抓的），不用 LLM 可能從對話歷史抄來的數字。
      // 注意：這裡不用 validationAllLinesValidated 當放行條件——逐行核對管的是新單抽取，
      // 合併本身沒經過逐行驗證，合併結果對不上客人說的總數就是不能發。
      const modTotal = computeTotal(order);
      const modCountMismatch = salvNow.customer_count != null && salvNow.customer_count !== modTotal.count;
      const modTotalMismatch = salvNow.customer_total != null && !modTotal.unknown.length && salvNow.customer_total !== modTotal.total;
      if (modCountMismatch || modTotalMismatch) {
        const gateIssues = [];
        if (modCountMismatch) gateIssues.push(`客人說共 ${salvNow.customer_count} 個，但合併後品項加起來是 ${modTotal.count} 個`);
        if (modTotalMismatch) gateIssues.push(`客人說總額 ${salvNow.customer_total} 元，但合併後品項加起來是 ${modTotal.total} 元`);
        if (prevOrder) order = JSON.parse(JSON.stringify(prevOrder));
        replyText = `不好意思，我這邊算的數量／金額跟您寫的不太一樣，想跟您確認一下再更新：\n${gateIssues.map((s) => `• ${s}`).join('\n')}\n麻煩您確認一下，謝謝！`;
        if (BOSS_USER_ID) {
          try {
            await linePush(BOSS_USER_ID, [`【數量／金額待確認】${order.name ? ` ${order.name}` : ''}${order.pickup_time ? `（${order.pickup_time}）` : ''}\n${gateIssues.join('；')}\n客人原文：${text.slice(0, 300)}`]);
          } catch (e) { console.error('[push boss]', e.message); }
        }
      } else {
        justModified = true;
        const totalInfo = computeTotal(order);
        const correction = checkStatedTotal(order, totalInfo);
        replyText = orderReceipt(order, totalInfo, { modified: true, correction: correction ? correction.customer : null });
      }
    } else {
      // 純聊天，不動訂單
      replyText = result.reply || '收到！';
    }
  }
  // --- 自動成立（2026-11-17 改：資料齊了直接登記、通知老闆，不再等客人回「確認」）---
  // 防線：外送單要有地址才能成立；自取單不用地址（2026-12-07 老闆指示）
  else if (isComplete(order)) {
    // 總數驗證（2026-11-24 邱小姐事故）：本則訊息寫了總數、但逐行金額無法完全核對時，
    // 總數與整筆訂單對不上就先不要登記，問客人、通知老闆，訂單維持 collecting 等確認。
    // 逐行金額都對得上時信任逐行結果（客人自算的總數錯了也沒關係，照正確的登記＋提醒，見 checkStatedTotal）。
    const totalInfoGate = computeTotal(order);
    const countMismatchGate = order.customer_count != null && order.customer_count !== totalInfoGate.count;
    const totalMismatchGate = order.customer_total != null && !totalInfoGate.unknown.length && order.customer_total !== totalInfoGate.total;
    if ((countMismatchGate || totalMismatchGate) && !validationAllLinesValidated) {
      const gateIssues = [];
      if (countMismatchGate) gateIssues.push(`客人說共 ${order.customer_count} 個，但品項加起來是 ${totalInfoGate.count} 個`);
      if (totalMismatchGate) gateIssues.push(`客人自算總額 ${order.customer_total} 元，但依菜單品項加起來是 ${totalInfoGate.total} 元`);
      replyText = `不好意思，我這邊算的數量／金額跟您寫的不太一樣，想跟您確認一下再登記：\n${gateIssues.map((s) => `• ${s}`).join('\n')}\n麻煩您確認一下，謝謝！`;
      if (BOSS_USER_ID) {
        try {
          await linePush(BOSS_USER_ID, [`【數量／金額待確認】${order.name ? ` ${order.name}` : ''}${order.pickup_time ? `（${order.pickup_time}）` : ''}\n${gateIssues.join('；')}\n客人原文：${text.slice(0, 300)}`]);
        } catch (e) { console.error('[push boss]', e.message); }
      }
      // 不設定 justFinalized：不登記、不寫檔，訂單維持 collecting，等客人確認後再完成
    } else {
      justFinalized = true;
      order.status = 'confirmed';
      order.confirmedAt = Date.now();
      const totalInfo = computeTotal(order);
      const correction = checkStatedTotal(order, totalInfo);
      replyText = orderReceipt(order, totalInfo, { correction: correction ? correction.customer : null });
    }
  }
  // --- 缺資料：問缺的 ---
  else if (order) {
    if (!order.address && order.delivery_type !== 'pickup' && order.items && order.items.length && order.name && order.phone) {
      replyText = '請問這筆是要外送還是自取呢？外送的話再麻煩提供外送地址，自取的話跟我說一聲「自取」就好，我幫您登記喔！';
    } else {
      const missing = [];
      if (!order.items || !order.items.length) missing.push('餐點品項');
      if (!order.pickup_time) missing.push('取餐時間');
      if (!order.name) missing.push('稱呼');
      if (!order.phone) missing.push('電話');
      if (order.delivery_type !== 'pickup' && !order.address) missing.push('外送地址');
      replyText = `好的，記下了。再麻煩提供${missing.join('、')}，我們好為您完成預訂，謝謝！`;
    }
    order.status = 'collecting';
  }

  session.history.push({ role: 'assistant', content: replyText });
  session.order = order && order.status !== 'none' ? order : null;

  // 訂單剛成立：寫入客人檔案＋推播通知老闆（每單扣 1 則額度）
  if (justFinalized && order) {
    console.log('[ORDER CONFIRMED]', JSON.stringify({ userId, ...order }));
    await db.saveOrder({ userId, name: order.name, phone: order.phone, items: order.items, pickup_time: order.pickup_time });
    if (BOSS_USER_ID) {
      const totalInfo = computeTotal(order);
      const correction = checkStatedTotal(order, totalInfo);
      try {
        await linePush(BOSS_USER_ID, [bossOrderText(order, totalInfo, { correction: correction ? correction.boss : null })]);
      } catch (e) { console.error('[push boss]', e.message); }
    }
  }
  // 訂單剛被修改：只推播老闆（不重複寫訂購記錄）
  if (justModified && order && BOSS_USER_ID) {
    const totalInfo = computeTotal(order);
    const correction = checkStatedTotal(order, totalInfo);
    try {
      await linePush(BOSS_USER_ID, [bossOrderText(order, totalInfo, { modified: true, correction: correction ? correction.boss : null })]);
    } catch (e) { console.error('[push boss]', e.message); }
  }

  // LLM 順手記下的客人偏好 → 寫入檔案
  if (result.customer_note) {
    await db.updateNote(userId, result.customer_note);
  }

  await db.saveSession(userId); // 每次處理完寫回試算表，部署重啟不遺失
  await lineReply(event.replyToken, [replyText]);
}

module.exports = { handleMessage, orderSummary, salvage, salvageResult, extractLineOrders, reconcileItemsWithText, normalizePickupTime };
