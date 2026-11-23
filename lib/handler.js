// 訊息處理：會話狀態＋訂單狀態機＋LINE reply＋客人檔案
const { chat } = require('./llm');
const db = require('./customer-db');
const { holidayName, parsePickupDate, taiwanToday } = require('./holidays');

const CHANNEL_ACCESS_TOKEN = process.env.LINE_CHANNEL_ACCESS_TOKEN;
const BOSS_USER_ID = process.env.BOSS_USER_ID; // 老闆私人 LINE 的 userId（U 開頭），有設才推播

// 自取分流（2026-11-03 老闆指示）：LINE 只接外送預訂，自取一律導向線上點餐系統
// 背景：唐小姐 2026-11-03 晚餐時段用 LINE 點自取單、艾琳確認成立，但老闆忙著出餐沒看到，
// 客人到店無餐可取、憤而離去並封鎖。自取單走線上系統直接進店裡系統，不再經 LINE 接單。
const PICKUP_ORDER_URL = 'line://app/1607331440-2dNpzWeB?type=order&id=d3f611418e5e4edb8eeb0bb754af3317';
const PICKUP_RE = /自取|自己拿|現場取|過去拿|來拿|到店取|外帶|自己來拿|我去拿|親取/;
const PICKUP_REDIRECT = `先跟您說明一下，我是穀雨的 AI 輔助點餐小幫手艾琳 😊 LINE 這邊是接外送預訂的；如果是要自取，麻煩用我們的線上點餐自取系統下單，單會直接進店裡系統喔：${PICKUP_ORDER_URL}`;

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
const GLOBAL_KW_RE = /(不要筷子|不要袋子|不要湯匙|不要吸管|不要餐具|不用袋子|不用餐具|錢放[^，。；;\n]*|便當[^，。；;\n]*交給守衛[^，。；;\n]*|交給守衛[^，。；;\n]*)/;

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
  if (fields.pickup_time && fields.pickup_time !== order.pickup_time) {
    order.pickup_time = fields.pickup_time;
    changed = true;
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

// LLM 格式跑掉時的最後救援：用正規表示式從訊息抓姓名、電話、外送地址、品項
// 電話正規（2026-10-30 修：舊版不認帶分隔符的手機，客人寫 0937-930160、0937-930-160
// 都抓不到，艾琳就會一直重問電話）：手機 09 開頭 10 碼，- 或空白可出現在數字間；
// 市話 0X 開頭，可帶分機 #121；2026-11-12 補：無區碼的 7 碼市話＋分機（例：2160121#2232，
// 客人寫「聯絡人電話：2160121#2232」時舊版因無 0 開頭而抓不到，艾琳重問電話）
const PHONE_RE = /09\d{2}[- ]?\d{3}[- ]?\d{3}|0\d[- ]?\d{3,4}[- ]?\d{4}(?:#\d+)?|\d{7}#\d+/;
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
    const lines = text.split('\n');
    for (const line of lines) {
      const t = line.trim();
      if (t && !PHONE_RE.test(t) && !new RegExp(`^[${SURNAMES}]`).test(t) &&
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
  const itemRe = /([0-9一二兩三四五六七八九十]+)[ \t]*個?[ \t]*([^\d\s，,。；;]+)/g;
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
  if (noteHits.size) out.generalNote = [...noteHits].join('、');
  // 客人自算的總數量／總金額（例：「共5個690元」）：只認「共 N 個 M 元」與「總共／合計／一共／總計 M 元」寫法
  const countM = text.match(/共\s*(\d+)\s*[個盒份]/);
  if (countM) out.customer_count = parseInt(countM[1], 10);
  const totalM = text.match(/共\s*\d+\s*[個盒份][，,、\s]*\$?\s*(\d+)\s*元/) || text.match(/(?:總共|合計|一共|總計)\s*\$?\s*(\d+)\s*元/) || text.match(/共\s*\$(\d+)/) || text.match(/共\s*(\d+)\s*元/);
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
  if (s.address) { order.address = s.address; updated = true; }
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

  // 品項＋姓名＋電話＋外送地址都有了 → 給訂單摘要請客人確認
  // 沒有外送地址時不進 confirming（LINE 只接外送預訂），改問缺的資料
  if (order.name && order.phone && order.items && order.items.length && order.address) {
    return { reply: orderSummary(order), order: { ...order, status: 'confirming' }, customer_note: null };
  }
  // 還缺資料 → 問缺的
  const missing = [];
  if (!order.items || !order.items.length) missing.push('餐點品項');
  if (!order.pickup_time) missing.push('取餐時間');
  if (!order.name) missing.push('稱呼');
  if (!order.phone) missing.push('電話');
  if (!order.address) missing.push('外送地址');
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

  // 自取分流攔截（程式碼擋下，不靠 prompt）：進行中的訂單或本則訊息已有品項，
  // 且客人說要自取、又沒有外送地址 → 不接單、不產生摘要，直接導向線上點餐自取系統。
  // 有外送地址時不攔（那是外送單）；沒品項的純提問交給 LLM 回答。
  if (!BOSS_USER_ID || userId !== BOSS_USER_ID) {
    const salv = salvage(text);
    const hasOrderIntent = (session.order && session.order.items && session.order.items.length) || salv.items.length;
    const hasAddress = (session.order && session.order.address) || salv.address;
    if (hasOrderIntent && !hasAddress && PICKUP_RE.test(text)) {
      session.order = null;
      session.history.push({ role: 'assistant', content: PICKUP_REDIRECT });
      await db.saveSession(userId);
      await lineReply(event.replyToken, [PICKUP_REDIRECT]);
      return;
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
      if (ord.items && ord.items.length && ord.name && ord.phone && ord.address) {
        result = { reply: orderSummary(ord), order: { ...ord, status: 'confirming' }, customer_note: null };
      } else if (ord.items?.length || ord.name || ord.phone || ord.address || ord.pickup_time) {
        const missing = [];
        if (!ord.items || !ord.items.length) missing.push('餐點品項');
        if (!ord.pickup_time) missing.push('取餐時間');
        if (!ord.name) missing.push('稱呼');
        if (!ord.phone) missing.push('電話');
        if (!ord.address) missing.push('外送地址');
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
  // 救援補充（不論 LLM 有沒有抽到品項）：客人自算的總額／總數量、整筆備註，LLM 沒給時用救援的補
  if (fields.customer_total == null && salvNow.customer_total != null) fields.customer_total = salvNow.customer_total;
  if (fields.customer_count == null && salvNow.customer_count != null) fields.customer_count = salvNow.customer_count;
  if (!fields.generalNote && salvNow.generalNote) fields.generalNote = salvNow.generalNote;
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
      if (fields.pickup_time) order.pickup_time = fields.pickup_time;
      if (fields.name) order.name = fields.name;
      if (fields.phone) order.phone = normalizePhone(fields.phone);
      if (fields.address) order.address = fields.address;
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

  const isComplete = (o) => o && o.items && o.items.length && o.name && o.phone && o.address && o.pickup_time;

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
      justModified = true;
      const totalInfo = computeTotal(order);
      const correction = checkStatedTotal(order, totalInfo);
      replyText = orderReceipt(order, totalInfo, { modified: true, correction: correction ? correction.customer : null });
    } else {
      // 純聊天，不動訂單
      replyText = result.reply || '收到！';
    }
  }
  // --- 自動成立（2026-11-17 改：資料齊了直接登記、通知老闆，不再等客人回「確認」）---
  // 防線不變：沒有外送地址的訂單絕對不能在 LINE 成立
  else if (isComplete(order)) {
    justFinalized = true;
    order.status = 'confirmed';
    order.confirmedAt = Date.now();
    const totalInfo = computeTotal(order);
    const correction = checkStatedTotal(order, totalInfo);
    replyText = orderReceipt(order, totalInfo, { correction: correction ? correction.customer : null });
  }
  // --- 缺資料：問缺的 ---
  else if (order) {
    if (!order.address && order.items && order.items.length && order.name && order.phone) {
      replyText = `請問這筆是要外送嗎？再麻煩提供外送地址，我幫您登記外送預訂喔！如果是自取，請直接用我們的線上點餐自取系統下單：${PICKUP_ORDER_URL}`;
    } else {
      const missing = [];
      if (!order.items || !order.items.length) missing.push('餐點品項');
      if (!order.pickup_time) missing.push('取餐時間');
      if (!order.name) missing.push('稱呼');
      if (!order.phone) missing.push('電話');
      if (!order.address) missing.push('外送地址');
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

module.exports = { handleMessage, orderSummary, salvage, salvageResult };
