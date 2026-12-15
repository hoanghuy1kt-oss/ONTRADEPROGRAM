const crypto = require('crypto');

const FIREBASE_PROJECT_ID = 'ontrade-contrated';
const FIRESTORE_BASE_URL = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents`;
const ZALO_SETTINGS_DOC_URL = `${FIRESTORE_BASE_URL}/zalo_settings/config`;
const ZALO_API_BASE = 'https://bot-api.zaloplatforms.com';
const PS_SUBMIT_URL = 'https://ontradeprogram.vercel.app/PS';

function getBotToken() {
  return (process.env.ZALO_BOT_TOKEN || '').trim();
}

function getWebhookSecret(token) {
  if (process.env.ZALO_WEBHOOK_SECRET) {
    return process.env.ZALO_WEBHOOK_SECRET.trim();
  }
  return crypto.createHash('sha256').update(`${token}:ontrade_zalo`).digest('hex').slice(0, 32);
}

async function parseJsonBody(req) {
  if (req.body && typeof req.body === 'object') {
    return req.body;
  }
  if (typeof req.body === 'string' && req.body.trim()) {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return await new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function decodeFirestoreSettings(doc) {
  const fields = (doc && doc.fields) || {};
  const enabled = fields.enabled && typeof fields.enabled.booleanValue === 'boolean'
    ? fields.enabled.booleanValue
    : true;
  const rawGroups = (fields.groups && fields.groups.arrayValue && fields.groups.arrayValue.values) || [];
  const groups = rawGroups
    .map((item) => {
      const f = (item && item.mapValue && item.mapValue.fields) || {};
      return {
        chatId: f.chatId ? f.chatId.stringValue || '' : '',
        label: f.label ? f.label.stringValue || '' : '',
        chatType: f.chatType ? f.chatType.stringValue || 'GROUP' : 'GROUP',
        addedAt: f.addedAt ? f.addedAt.stringValue || '' : ''
      };
    })
    .filter((g) => Boolean(g.chatId));

  return {
    enabled,
    groups,
    updatedAt: fields.updatedAt ? fields.updatedAt.stringValue || '' : ''
  };
}

function encodeFirestoreSettings(settings) {
  const groups = Array.isArray(settings.groups) ? settings.groups : [];
  return {
    fields: {
      enabled: { booleanValue: settings.enabled !== false },
      updatedAt: { stringValue: new Date().toISOString() },
      groups: {
        arrayValue: {
          values: groups.map((g) => ({
            mapValue: {
              fields: {
                chatId: { stringValue: String(g.chatId || '') },
                label: { stringValue: String(g.label || '') },
                chatType: { stringValue: String(g.chatType || 'GROUP') },
                addedAt: { stringValue: String(g.addedAt || new Date().toISOString()) }
              }
            }
          }))
        }
      }
    }
  };
}

async function readZaloSettings() {
  try {
    const res = await fetch(ZALO_SETTINGS_DOC_URL);
    if (res.status === 404) {
      return { enabled: true, groups: [], updatedAt: '' };
    }
    if (!res.ok) {
      return { enabled: true, groups: [], updatedAt: '' };
    }
    const doc = await res.json();
    return decodeFirestoreSettings(doc);
  } catch (err) {
    console.error('Firestore read zalo_settings error:', err);
    return { enabled: true, groups: [], updatedAt: '' };
  }
}

async function writeZaloSettings(settings) {
  const payload = encodeFirestoreSettings(settings);
  const res = await fetch(ZALO_SETTINGS_DOC_URL, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Firestore write failed (${res.status}): ${text}`);
  }
  return await res.json();
}

async function callZaloApi(token, method, payload) {
  const res = await fetch(`${ZALO_API_BASE}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload || {})
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, error_code: res.status, description: text };
  }
}

function formatVnd(amount) {
  const num = Number(amount) || 0;
  return `${new Intl.NumberFormat('vi-VN').format(Math.round(num))} ₫`;
}

function buildPsReportMessage(report, summary) {
  const r = report || {};
  const s = summary || {};
  const sales = r.companyProductSales || {};
  const submitCount = Math.max(1, parseInt(s.todaySubmitCount, 10) || 1);
  const isDuplicate = submitCount > 1;
  const skuLines = Object.keys(sales)
    .filter((sku) => (parseInt(sales[sku], 10) || 0) > 0)
    .map((sku) => `• ${sku}: ${sales[sku]} chai`);

  const headerLine = isDuplicate
    ? `⚠️ GỬI BÁO CÁO THÀNH CÔNG (Lần ${submitCount}/1 - GỬI TRÙNG TRONG NGÀY!)`
    : `✅ GỬI BÁO CÁO THÀNH CÔNG (Lần ${submitCount}/1)`;

  const lines = [
    headerLine,
    ...(isDuplicate ? [`🚨 Cảnh báo: ${r.psName || 'PS'} đã gửi ${submitCount} lần trong ngày ${s.dateDisplay || r.reportDate || '-'}!`] : []),
    `📅 Ngày: ${s.dateDisplay || r.reportDate || '-'}${s.timeDisplay ? ` (${s.timeDisplay})` : ''}`,
    `🏠 Outlet: ${r.outletName || '-'}`,
    `👤 PS: ${r.psName || '-'}`,
    `🎁 CTKM: ${r.promoName || '-'}`,
    `🍷 Tỉ lệ bàn rượu: ${r.tableRatio || '-'} | 🍺 Bia: ${r.beerCustCount ?? 0} | 🥃 Đối thủ: ${r.competitorCustCount ?? 0}`,
    '',
    '🍾 Số lượng rượu công ty bán:',
    ...(skuLines.length > 0 ? skuLines : ['• Không có sản phẩm nào bán ra (0 chai)']),
    '',
    `📊 Hiệu suất tháng ${s.monthDisplay || ''}:`,
    `• Doanh số hôm nay: ${formatVnd(s.revenueToday)}`,
    `• Thực đạt tháng này: ${formatVnd(s.totalActual)}`,
    `• Chỉ tiêu tháng này: ${formatVnd(s.targetAmount)}`,
    `• % Hoàn thành (ACH): ${(Number(s.ach) || 0).toFixed(1)}%`
  ];

  const fullText = lines.join('\n');
  if (fullText.length <= 1980) return fullText;
  return `${fullText.slice(0, 1960)}\n... (đã rút gọn)`;
}

function extractChatInfoFromUpdate(update) {
  if (!update || typeof update !== 'object') return null;
  const msg = update.message || update;
  const chat = msg && msg.chat;
  if (!chat || !chat.id) return null;
  const from = msg.from || {};
  return {
    chatId: String(chat.id),
    chatType: chat.chat_type || 'GROUP',
    senderName: from.display_name || '',
    text: msg.text || ''
  };
}

function getVnNow() {
  return new Date(Date.now() + 7 * 60 * 60 * 1000);
}

function formatYmd(dateObj) {
  const y = dateObj.getUTCFullYear();
  const m = String(dateObj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dateObj.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function shiftYmd(ymd, deltaDays) {
  const parts = String(ymd || '').split('-').map(Number);
  if (parts.length !== 3) return ymd;
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + deltaDays));
  return formatYmd(dt);
}

function formatDmy(ymd) {
  const parts = String(ymd || '').split('-');
  return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : ymd;
}

function normalizeName(str) {
  return String(str || '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

function stripAccents(str) {
  return normalizeName(str)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

function namesMatch(a, b) {
  if (!a || !b) return false;
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (na === nb) return true;
  return stripAccents(na) === stripAccents(nb);
}

function parseCheckinCheckoutMessage(rawText) {
  const cleaned = String(rawText || '')
    .replace(/@bot\s+ps\s+submitted/gi, '')
    .replace(/@bot\.[\w.-]+/gi, '')
    .trim();

  const lower = cleaned.toLowerCase();
  const hasCheckout = /\bcheck\s*-?\s*out\b/i.test(lower);
  const hasCheckin = /\bcheck\s*-?\s*in\b/i.test(lower);

  let targetYmd = formatYmd(getVnNow());
  const dateMatch = cleaned.match(/ngày\s*:\s*(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/i);
  if (dateMatch) {
    const dd = dateMatch[1].padStart(2, '0');
    const mm = dateMatch[2].padStart(2, '0');
    const yyyy = dateMatch[3];
    targetYmd = `${yyyy}-${mm}-${dd}`;
  }

  let psName = '';
  const psMatch = cleaned.match(/(?:tên\s*nhân\s*viên|nhân\s*viên|tên\s*ps|họ\s*tên|ps)\s*:\s*([^\r\n]+)/i);
  if (psMatch) {
    psName = psMatch[1].trim();
  }

  let outletName = '';
  const outletMatch = cleaned.match(/(?:tên\s*outlet|outlet|quán|điểm\s*bán)\s*:\s*([^\r\n]+)/i);
  if (outletMatch) {
    outletName = outletMatch[1].trim();
  }

  const isCheckout = hasCheckout || (!hasCheckin && Boolean(psName && outletName));
  const isCheckin = hasCheckin && !hasCheckout;

  return {
    cleaned,
    isCheckout,
    isCheckin,
    targetYmd,
    psName,
    outletName
  };
}

function decodeReportDoc(doc) {
  const f = (doc && doc.fields) || {};
  return {
    id: f.id ? f.id.stringValue || '' : '',
    activityType: f.activityType ? f.activityType.stringValue || '' : '',
    outletName: f.outletName ? f.outletName.stringValue || '' : '',
    psName: f.psName ? f.psName.stringValue || '' : '',
    reportDate: f.reportDate ? f.reportDate.stringValue || '' : '',
    timestamp: f.timestamp ? f.timestamp.stringValue || '' : ''
  };
}

async function queryRecentPsReports(sinceYmd) {
  const res = await fetch(`${FIRESTORE_BASE_URL}:runQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'reports' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'reportDate' },
            op: 'GREATER_THAN_OR_EQUAL',
            value: { stringValue: sinceYmd }
          }
        }
      }
    })
  });
  if (!res.ok) {
    throw new Error(`Firestore runQuery reports failed (${res.status})`);
  }
  const rows = await res.json();
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.document)
    .map((row) => decodeReportDoc(row.document))
    .filter((r) => !r.activityType || r.activityType === 'PS');
}

async function queryCurrentMonthTargets(monthStr) {
  const res = await fetch(`${FIRESTORE_BASE_URL}:runQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'pg_targets' }],
        where: {
          fieldFilter: {
            field: { fieldPath: 'month' },
            op: 'EQUAL',
            value: { stringValue: monthStr }
          }
        }
      }
    })
  });
  if (!res.ok) {
    throw new Error(`Firestore runQuery pg_targets failed (${res.status})`);
  }
  const rows = await res.json();
  return (Array.isArray(rows) ? rows : [])
    .filter((row) => row && row.document && row.document.fields)
    .map((row) => {
      const f = row.document.fields;
      return {
        pg: f.pg ? f.pg.stringValue || '' : '',
        outlet: f.outlet ? f.outlet.stringValue || '' : '',
        month: f.month ? f.month.stringValue || '' : ''
      };
    })
    .filter((t) => Boolean(t.pg));
}

function reportMatchesShiftDate(report, targetYmd, vnNow) {
  if (report.reportDate === targetYmd) return true;
  if (!report.timestamp) return false;

  const repTime = new Date(report.timestamp).getTime();
  if (Number.isNaN(repTime)) return false;

  const repVn = new Date(repTime + 7 * 60 * 60 * 1000);
  const repVnHour = repVn.getUTCHours();
  const nowVnHour = vnNow.getUTCHours();
  const prevYmd = shiftYmd(targetYmd, -1);
  const nextYmd = shiftYmd(targetYmd, 1);

  // Overnight shift crossing midnight: report submitted evening before (14:00-23:59) for early-morning checkout (00:00-05:59)
  if (nowVnHour < 6 && report.reportDate === prevYmd && repVnHour >= 14) {
    return true;
  }
  // Overnight shift crossing midnight: report submitted after midnight (00:00-05:59) while checkout text wrote yesterday's date
  if (report.reportDate === nextYmd && repVnHour < 6) {
    return true;
  }
  return false;
}

function findMatchingPsReports(reports, parsed, senderName) {
  const vnNow = getVnNow();
  const dateFiltered = reports.filter((r) => reportMatchesShiftDate(r, parsed.targetYmd, vnNow));

  if (parsed.psName) {
    const exactMatches = dateFiltered.filter((r) => namesMatch(r.psName, parsed.psName));
    if (exactMatches.length > 0) return exactMatches;
  }

  if (!parsed.psName && senderName) {
    const senderMatches = dateFiltered.filter((r) => namesMatch(r.psName, senderName));
    if (senderMatches.length > 0) return senderMatches;
  }

  return [];
}

async function handleWebhookEvent(req, res, token, body) {
  const expectedSecret = getWebhookSecret(token);
  const incomingSecret = req.headers['x-bot-api-secret-token'];
  if (incomingSecret !== expectedSecret) {
    return res.status(401).json({ ok: false, error: 'Invalid webhook secret token' });
  }

  const chatInfo = extractChatInfoFromUpdate(body);
  if (!chatInfo) {
    return res.status(200).json({ ok: true, ignored: true });
  }

  try {
    const settings = await readZaloSettings();
    const exists = settings.groups.some((g) => g.chatId === chatInfo.chatId);
    let newlyAdded = false;

    if (!exists) {
      const defaultLabel = chatInfo.chatType === 'GROUP'
        ? `Nhóm Zalo (${chatInfo.senderName || chatInfo.chatId.slice(0, 8)})`
        : `Chat riêng (${chatInfo.senderName || chatInfo.chatId.slice(0, 8)})`;

      settings.groups.push({
        chatId: chatInfo.chatId,
        label: defaultLabel,
        chatType: chatInfo.chatType,
        addedAt: new Date().toISOString()
      });
      await writeZaloSettings(settings);
      newlyAdded = true;
    }

    const lowerText = (chatInfo.text || '').toLowerCase();
    const parsed = parseCheckinCheckoutMessage(chatInfo.text);
    const isConnectionCmd = newlyAdded ||
      lowerText.includes('ketnoi') ||
      lowerText.includes('kết nối') ||
      lowerText.includes('/id') ||
      lowerText.includes('ping');
    const isAuditCmd = !parsed.isCheckout && !parsed.isCheckin && (
      lowerText.includes('kiemtra') ||
      lowerText.includes('kiểm tra') ||
      lowerText.includes('chưa nộp') ||
      lowerText.includes('chua nop') ||
      /\bcheck\b/i.test(lowerText)
    );

    if (isConnectionCmd) {
      const replyText = [
        newlyAdded ? '✅ Đã tự động kết nối nhóm Zalo với hệ thống Diageo PS!' : '🤖 Bot PS submitted đang hoạt động trong nhóm này.',
        `🆔 Chat ID: ${chatInfo.chatId}`,
        '📢 Bot tự động báo khi PS submit web & kiểm tra nhắc nhở khi PS tag @Bot PS submitted lúc Check out.'
      ].join('\n');
      await callZaloApi(token, 'sendMessage', {
        chat_id: chatInfo.chatId,
        text: replyText
      });
      return res.status(200).json({ ok: true, chatId: chatInfo.chatId, newlyAdded, mode: 'connect' });
    }

    if (parsed.isCheckin) {
      const displayPs = parsed.psName || chatInfo.senderName || 'bạn';
      const replyText = [
        `👋 Đã ghi nhận Check-in của ${displayPs}${parsed.outletName ? ` tại ${parsed.outletName}` : ''}!`,
        `👉 Cuối ca nhớ nộp báo cáo số bán tại: ${PS_SUBMIT_URL}`
      ].join('\n');
      await callZaloApi(token, 'sendMessage', {
        chat_id: chatInfo.chatId,
        text: replyText
      });
      return res.status(200).json({ ok: true, chatId: chatInfo.chatId, mode: 'checkin' });
    }

    if (parsed.isCheckout) {
      const sinceYmd = shiftYmd(parsed.targetYmd, -1);
      const recentReports = await queryRecentPsReports(sinceYmd);
      const matches = findMatchingPsReports(recentReports, parsed, chatInfo.senderName);
      const displayPs = parsed.psName || chatInfo.senderName || 'PS';
      const displayOutlet = parsed.outletName || (matches[0] && matches[0].outletName) || '-';
      const displayDate = formatDmy(parsed.targetYmd);

      let replyText = '';
      if (!parsed.psName && matches.length === 0) {
        replyText = [
          '❓ Chưa nhận diện được "Tên Nhân Viên" trong tin Check out.',
          `Nếu ${chatInfo.senderName || 'bạn'} chưa gửi báo cáo số bán hôm nay (${displayDate}), vui lòng nộp ngay tại:`,
          PS_SUBMIT_URL
        ].join('\n');
      } else if (matches.length > 0) {
        replyText = [
          '✅ ĐÃ GHI NHẬN BÁO CÁO HỆ THỐNG',
          `👤 PS: ${displayPs}`,
          `🏠 Outlet: ${matches[0].outletName || displayOutlet}`,
          `📅 Ngày: ${displayDate} (Đã nộp ${matches.length}/1 lần${matches.length > 1 ? ' - Lưu ý tránh gửi trùng!' : ''})`,
          'Cảm ơn bạn đã hoàn thành báo cáo đầy đủ! 🎉'
        ].join('\n');
      } else {
        replyText = [
          '⏰ NHẮC NHỞ NỘP BÁO CÁO PS',
          `👤 PS: ${displayPs}`,
          `🏠 Outlet: ${displayOutlet}`,
          `📅 Ngày: ${displayDate}`,
          '',
          '⚠️ Hệ thống CHƯA ghi nhận báo cáo số bán cho ca làm việc này!',
          `👉 Vui lòng vào link nộp báo cáo ngay: ${PS_SUBMIT_URL}`
        ].join('\n');
      }

      await callZaloApi(token, 'sendMessage', {
        chat_id: chatInfo.chatId,
        text: replyText
      });
      return res.status(200).json({ ok: true, chatId: chatInfo.chatId, mode: 'checkout', submitted: matches.length > 0 });
    }

    if (isAuditCmd) {
      const vnNow = getVnNow();
      const todayYmd = formatYmd(vnNow);
      const currentMonth = todayYmd.slice(0, 7);
      const sinceYmd = shiftYmd(todayYmd, -1);
      const [targets, recentReports] = await Promise.all([
        queryCurrentMonthTargets(currentMonth),
        queryRecentPsReports(sinceYmd)
      ]);

      const uniquePgs = new Map();
      targets.forEach((t) => {
        const key = stripAccents(t.pg);
        if (key && !uniquePgs.has(key)) {
          uniquePgs.set(key, { pg: t.pg, outlet: t.outlet });
        }
      });

      const submittedToday = recentReports.filter((r) => reportMatchesShiftDate(r, todayYmd, vnNow));
      const missingList = [];
      const doneList = [];

      uniquePgs.forEach((info) => {
        const hasRep = submittedToday.some((r) => namesMatch(r.psName, info.pg));
        if (hasRep) doneList.push(info);
        else missingList.push(info);
      });

      const lines = [
        `📋 KIỂM TRA NỘP BÁO CÁO NGÀY ${formatDmy(todayYmd)}`,
        `✅ Đã nộp: ${doneList.length} PS | ⏰ Chưa nộp: ${missingList.length} PS`
      ];

      if (missingList.length > 0) {
        lines.push('', '⚠️ Danh sách chưa thấy báo cáo trên web:');
        missingList.slice(0, 25).forEach((m) => {
          lines.push(`• ${m.pg}${m.outlet ? ` (${m.outlet})` : ''}`);
        });
        lines.push('', `👉 Link nộp báo cáo: ${PS_SUBMIT_URL}`);
      } else if (uniquePgs.size === 0) {
        lines.push('', `ℹ️ Chưa có danh sách Target tháng ${currentMonth} để đối chiếu.`);
      } else {
        lines.push('', '🎉 Tất cả PS có Target tháng này đều đã nộp báo cáo!');
      }

      await callZaloApi(token, 'sendMessage', {
        chat_id: chatInfo.chatId,
        text: lines.join('\n').slice(0, 1980)
      });
      return res.status(200).json({ ok: true, chatId: chatInfo.chatId, mode: 'audit', missing: missingList.length });
    }

    return res.status(200).json({ ok: true, chatId: chatInfo.chatId, newlyAdded });
  } catch (err) {
    console.error('Webhook handling error:', err);
    return res.status(200).json({ ok: true, error: err.message });
  }
}

module.exports = async (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  const token = getBotToken();
  const body = req.method === 'POST' ? await parseJsonBody(req) : {};
  const action = (req.query && req.query.action) || (body && body.action) || '';

  // Detect incoming Zalo Webhook POST event (no explicit action or action=webhook)
  if (req.method === 'POST' && (action === 'webhook' || (!action && (body.event_name || (body.message && body.message.chat))))) {
    if (!token) {
      return res.status(200).json({ ok: false, missingToken: true });
    }
    return handleWebhookEvent(req, res, token, body);
  }

  if (!token) {
    return res.status(200).json({
      ok: false,
      missingToken: true,
      error: 'Chưa cấu hình biến môi trường ZALO_BOT_TOKEN trên Vercel.'
    });
  }

  try {
    if (req.method === 'GET' && (action === 'status' || !action)) {
      const [meRes, webhookRes, settings] = await Promise.all([
        callZaloApi(token, 'getMe'),
        callZaloApi(token, 'getWebhookInfo'),
        readZaloSettings()
      ]);
      return res.status(200).json({
        ok: Boolean(meRes && meRes.ok),
        tokenConfigured: true,
        bot: meRes && meRes.result ? meRes.result : null,
        botError: meRes && !meRes.ok ? meRes.description : null,
        webhook: webhookRes && webhookRes.result ? webhookRes.result : null,
        settings
      });
    }

    if (req.method === 'POST' && action === 'setup-webhook') {
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const webhookUrl = (body && body.webhookUrl) || `${proto}://${host}/api/zalo`;
      const secretToken = getWebhookSecret(token);

      const result = await callZaloApi(token, 'setWebhook', {
        url: webhookUrl,
        secret_token: secretToken
      });
      return res.status(200).json({
        ok: Boolean(result && result.ok),
        webhookUrl,
        result
      });
    }

    if (req.method === 'POST' && action === 'delete-webhook') {
      const result = await callZaloApi(token, 'deleteWebhook', {});
      return res.status(200).json({
        ok: Boolean(result && result.ok),
        result
      });
    }

    if (req.method === 'POST' && action === 'discover') {
      const webhookRes = await callZaloApi(token, 'getWebhookInfo');
      const currentWebhookUrl = webhookRes && webhookRes.result && webhookRes.result.url;
      if (currentWebhookUrl) {
        return res.status(200).json({
          ok: false,
          webhookActive: true,
          webhookUrl: currentWebhookUrl,
          error: 'Webhook đang bật nên không dùng getUpdates được. Hãy tag @Bot PS submitted trong nhóm Zalo để bot tự động lưu nhóm!'
        });
      }

      const foundMap = new Map();
      for (let i = 0; i < 5; i++) {
        const upd = await callZaloApi(token, 'getUpdates', { timeout: 1 });
        if (!upd || !upd.ok || !upd.result) break;
        const items = Array.isArray(upd.result) ? upd.result : [upd.result];
        if (items.length === 0) break;
        items.forEach((item) => {
          const info = extractChatInfoFromUpdate(item);
          if (info && info.chatId) {
            foundMap.set(info.chatId, info);
          }
        });
      }

      return res.status(200).json({
        ok: true,
        chats: Array.from(foundMap.values())
      });
    }

    if (req.method === 'POST' && action === 'test') {
      const settings = await readZaloSettings();
      const targetIds = body && body.chatId
        ? [String(body.chatId).trim()]
        : settings.groups.map((g) => g.chatId);

      if (targetIds.length === 0) {
        return res.status(200).json({
          ok: false,
          error: 'Chưa có Group Chat ID nào được cấu hình.'
        });
      }

      const text = [
        '🔔 [KIỂM TRA KẾT NỐI ZALO BOT]',
        'Bot PS submitted đã sẵn sàng gửi thông báo vào nhóm này mỗi khi PS hoàn tất báo cáo!'
      ].join('\n');

      const results = await Promise.all(
        targetIds.map(async (chatId) => {
          const r = await callZaloApi(token, 'sendMessage', { chat_id: chatId, text });
          return { chatId, ok: Boolean(r && r.ok), description: r && r.description ? r.description : '' };
        })
      );

      const successCount = results.filter((r) => r.ok).length;
      return res.status(200).json({
        ok: successCount > 0,
        results,
        error: successCount === 0 ? (results[0] && results[0].description) || 'Gửi tin nhắn thất bại' : null
      });
    }

    if (req.method === 'POST' && action === 'notify') {
      const settings = await readZaloSettings();
      if (!settings.enabled || !settings.groups || settings.groups.length === 0) {
        return res.status(200).json({
          ok: true,
          skipped: true,
          reason: !settings.enabled ? 'Zalo notification disabled' : 'No Zalo groups configured'
        });
      }

      const text = buildPsReportMessage(body.report, body.summary);
      const results = await Promise.all(
        settings.groups.map(async (group) => {
          const r = await callZaloApi(token, 'sendMessage', {
            chat_id: group.chatId,
            text
          });
          return {
            chatId: group.chatId,
            ok: Boolean(r && r.ok),
            description: r && r.description ? r.description : ''
          };
        })
      );

      return res.status(200).json({
        ok: results.some((r) => r.ok),
        results
      });
    }

    return res.status(400).json({ ok: false, error: `Unsupported action: ${action}` });
  } catch (err) {
    console.error('Zalo API handler error:', err);
    return res.status(500).json({ ok: false, error: err.message });
  }
};
