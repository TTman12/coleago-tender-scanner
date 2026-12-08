// EMAIL IN. Emails arrive here (from the intake inbox script, or any inbound-email
// service that posts JSON) and flow through the same judge, dashboard and digest
// as everything else.
//
// Two kinds of email:
//   1. DevelopmentAid tender alerts. One email holds many tenders, so it is split
//      into one item per tender and each is judged on its own.
//   2. Anything else (regulator newsletters etc). Sent through whole, as before.
//
// Self-contained on purpose: no imports.

function strip(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}


// Like strip(), but keeps link addresses as "text <url>". The tender parsers find
// tenders by their links, and a plain-text version of an HTML-only email often loses them.
function htmlToText(html) {
  // Links are written with temporary markers, because strip() removes anything in <...>.
  const withLinks = String(html || '').replace(
    /<a\b[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (m, href, inner) => {
      const label = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      return (label ? label + ' ' : '') + '\u2039' + href.replace(/&amp;/gi, '&') + '\u203A';
    }
  );
  return strip(withLinks).replace(/\u2039/g, '<').replace(/\u203A/g, '>');
}

const PROVIDER_LINK = /tendersinfo\.net\/TenderDetail|developmentaid\.org\/tenders\/view/i;

// Newsletters carry a lot of boilerplate. Drop the obvious lines so the judge
// reads the actual content rather than unsubscribe footers.
function tidy(text) {
  const junk = /^(unsubscribe|view (this )?(email )?in browser|manage (your )?(preferences|subscription)|privacy policy|copyright|all rights reserved|follow us|sent to |if you no longer|update your preferences|©)/i;
  return String(text || '')
    .split('\n')
    .filter((line) => {
      const l = line.trim();
      if (!l) return true;
      if (junk.test(l)) return false;
      if (l.length < 3) return false;
      return true;
    })
    .join('\n')
    .trim();
}

// ---------------------------------------------------------------------------
// DevelopmentAid parsing
// ---------------------------------------------------------------------------

// A DevelopmentAid alert is a list of blocks like:
//
//   Title of the tender <https://www.developmentaid.org/tenders/view/1714487/slug?utm...>
//   new            (or "updated")
//   Funding agency: ...
//   Location: ...
//   Sectors: ...
//   Category: ...        (older emails say "Contract type:")
//   Budget: ...
//   Deadline: ...
//
// The fields may sit on one line ("Funding agency: X") or the label may be on its
// own line with the value on the next, depending on how the email was forwarded.

export function isDevAidEmail({ from = '', subject = '', text = '' } = {}) {
  const f = String(from).toLowerCase();
  const s = String(subject).toLowerCase();
  if (f.includes('developmentaid')) return true;
  if (/funding opportunit(y|ies) from developmentaid/.test(s)) return true;
  // Forwarded by a person: the original sender is quoted in the body.
  return /from:\s*developmentaid/i.test(text) || /developmentaid\.org\/tenders\/view\//i.test(text);
}

// Removes tracking parameters (they identify the recipient) and keeps the plain
// tender address, which also gives a stable id.
function cleanTenderUrl(u) {
  const m = String(u || '').match(/https?:\/\/(?:www\.)?developmentaid\.org\/tenders\/view\/(\d+)(?:\/([\w-]+))?/i);
  if (!m) return { url: '', id: '' };
  return {
    id: m[1],
    url: 'https://www.developmentaid.org/tenders/view/' + m[1] + (m[2] ? '/' + m[2] : ''),
  };
}

const LABELS = ['Funding agency', 'Location', 'Sectors', 'Category', 'Contract type', 'Budget', 'Deadline'];

export function parseDevAid(raw) {
  // Work from the plain text. Put each link on its own line after the title.
  const text = String(raw || '').replace(/\r/g, '');
  const lines = text.split('\n').map((l) => l.trim());

  // Find every tender title: a line that carries a link to /tenders/view/<id>.
  // (Text and link may be on one line, as "Title <url>", or the link may be alone.)
  const starts = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const m = l.match(/(.*?)\s*<?\s*(https?:\/\/(?:www\.)?developmentaid\.org\/tenders\/view\/\d+[^\s>]*)\s*>?/i);
    if (!m) continue;
    let title = m[1].trim();
    // If the link stands alone, the title is the nearest non-empty line above.
    if (!title) {
      for (let j = i - 1; j >= 0 && j >= i - 3; j--) {
        if (lines[j] && !/^(new|updated|open)$/i.test(lines[j])) { title = lines[j]; break; }
      }
    }
    starts.push({ i, title, link: m[2] });
  }

  const tenders = [];
  const seenIds = new Set();
  for (let k = 0; k < starts.length; k++) {
    const { i, title, link } = starts[k];
    const end = k + 1 < starts.length ? starts[k + 1].i : lines.length;
    const block = lines.slice(i + 1, end);

    const { id, url } = cleanTenderUrl(link);
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);

    const fields = {};
    let status = '';
    for (let b = 0; b < block.length; b++) {
      const line = block[b];
      if (!status && /^(new|updated)$/i.test(line)) { status = line.toLowerCase(); continue; }
      for (const label of LABELS) {
        const re = new RegExp('^' + label + '\\s*:\\s*(.*)$', 'i');
        const lm = line.match(re);
        if (!lm) continue;
        let val = lm[1].trim();
        if (!val) {
          // value is on the next non-empty line
          for (let n = b + 1; n < block.length; n++) {
            if (block[n]) { val = block[n]; break; }
          }
        }
        // drop a trailing link
        val = val.replace(/\s*<https?:[^>]*>?/g, '').trim();
        const key = label === 'Contract type' ? 'Category' : label;
        if (val && !fields[key]) fields[key] = val;
        break;
      }
    }

    // A block with no fields is not a tender (e.g. a banner link).
    if (!fields['Funding agency'] && !fields.Deadline && !fields.Location) continue;

    tenders.push({ id, url, title, status, ...fields });
  }
  return tenders;
}

// Turns one parsed tender into the text the judge reads.
function tenderToText(t) {
  const parts = [t.title];
  if (t.status) parts.push('Status: ' + t.status);
  if (t['Funding agency']) parts.push('Funding agency: ' + t['Funding agency']);
  if (t.Location) parts.push('Location: ' + t.Location);
  if (t.Sectors) parts.push('Sectors: ' + t.Sectors);
  if (t.Category) parts.push('Category: ' + t.Category);
  if (t.Budget) parts.push('Budget: ' + t.Budget);
  if (t.Deadline) parts.push('Deadline: ' + t.Deadline);
  parts.push(
    'Note: this is a headline summary from a DevelopmentAid alert email. Only the details above are available; ' +
    'the full notice is behind a login. Judge on what is shown. If the title is vague but the sector, ' +
    'country or funder could fit, say so in the rationale rather than scoring it zero.'
  );
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// TendersInfo parsing
// ---------------------------------------------------------------------------

// A TendersInfo alert opens with a summary list, then a "Tender Details" section
// where each tender looks like:
//
//   12. Japan -Consulting services for the current assessment of ...<https://tendersinfo.net/TenderDetail/Tenderinformation?tenderNo=104460235&...>
//   Ref 102063427
//   Org City Of Stratford
//   Country Canada
//   Tender Value Refer Document
//   Notice No rft-2026-18
//   Source Link<https://original-notice-site/...>
//   Deadline 25-11-2026
//   Description Tenders Are Invited For ...
//   [Go Top]
//
// The summary list repeats the titles without links, so it is ignored.

export function isTendersInfoEmail({ from = '', subject = '', text = '' } = {}) {
  const f = String(from).toLowerCase();
  const s = String(subject).toLowerCase();
  if (f.includes('tendersinfo')) return true;
  if (/tenders of your category|tendersinfo/.test(s)) return true;
  return /tendersinfo\.net\/TenderDetail/i.test(text);
}

const TI_FIELDS = ['Ref', 'Org', 'Address', 'Country', 'Bid Type', 'Location', 'Tender Value', 'Emd', 'Notice No', 'Deadline'];

export function parseTendersInfo(raw) {
  const lines = String(raw || '').replace(/\r/g, '').split('\n').map((l) => l.trim());
  const starts = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\d+\.\s*(.*?)\s*<?(https?:\/\/(?:www\.)?tendersinfo\.net\/TenderDetail\/[^\s>]*)>?\s*$/i);
    if (m) starts.push({ i, title: m[1].trim(), link: m[2] });
  }

  const tenders = [];
  const seen = new Set();
  for (let k = 0; k < starts.length; k++) {
    const { i, title, link } = starts[k];
    const end = k + 1 < starts.length ? starts[k + 1].i : lines.length;
    const idm = link.match(/tenderNo=(\d+)/i);
    const id = idm ? idm[1] : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const t = { id, title };
    let inDesc = false;
    const desc = [];
    for (let j = i + 1; j < end; j++) {
      const line = lines[j];
      if (/^\[go top\]/i.test(line)) break;
      if (inDesc) { if (line) desc.push(line); continue; }
      const src = line.match(/^Source Link.*?(https?:\/\/[^\s<>]+)/i);
      if (src) { t.sourceUrl = src[1].trim(); continue; }
      if (/^Docs\b/i.test(line)) continue;
      const dm = line.match(/^Description\s*(.*)$/i);
      if (dm) { inDesc = true; if (dm[1]) desc.push(dm[1]); continue; }
      for (const f of TI_FIELDS) {
        const fm = line.match(new RegExp('^' + f + '\\b\\s*(.*)$', 'i'));
        if (!fm) continue;
        let val = fm[1].trim();
        if (!val) {
          // The value may sit on the next line (HTML layouts). Don't swallow the next label.
          const nxt = (lines[j + 1] || '').trim();
          const isLabel = /^(Ref|Org|Address|Country|Bid Type|Location|Tender Value|Emd|Notice No|Source Link|Deadline|Docs|Description)\b/i.test(nxt);
          if (nxt && !isLabel) val = nxt;
        }
        if (val && !t[f]) t[f] = val;
        break;
      }
    }
    // Some fields carry translation-service debris; drop it.
    for (const f of TI_FIELDS) if (t[f] && /Detected_Language|Translated_Text/.test(t[f])) delete t[f];
    t.description = desc.join(' ').replace(/\s+/g, ' ').replace(/\{[^}]*Detected_Language[^}]*\}/g, '').trim();
    tenders.push(t);
  }
  return tenders;
}

function tendersInfoToText(t) {
  const parts = [t.title];
  if (t.Org) parts.push('Organisation: ' + t.Org);
  if (t.Country) parts.push('Country: ' + t.Country);
  if (t['Tender Value'] && !/refer document/i.test(t['Tender Value'])) parts.push('Value: ' + t['Tender Value']);
  if (t.Ref) parts.push('Reference: ' + t.Ref);
  if (t.Deadline) parts.push('Deadline: ' + t.Deadline);
  if (t.description) parts.push('Description: ' + t.description);
  parts.push(
    'Note: this is a short summary from an alert email, and the description may be cut off. ' +
    'Judge on what is shown. If it is vague but the subject area could fit, say so in the rationale rather than scoring it zero.'
  );
  return parts.join('\n');
}

// A deadline already in the past is dropped here, before it costs a judge call.
// Understands "26 Oct, 2026" (DevelopmentAid) and "25-11-2026" (TendersInfo).
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function parseDeadline(s) {
  const str = String(s || '');
  let m = str.match(/(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s+(\d{4})/);
  if (m) {
    const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mon === undefined) return null;
    return new Date(Date.UTC(+m[3], mon, +m[1], 23, 59, 59));
  }
  m = str.match(/(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})/);
  if (m) return new Date(Date.UTC(+m[3], +m[2] - 1, +m[1], 23, 59, 59));
  return null;
}

// ---------------------------------------------------------------------------
// Fallback for email formats we have no parser for
// ---------------------------------------------------------------------------

// The judge reads one item at a time and only the first few thousand characters, so a
// long email from an unfamiliar tender service is cut into pieces and every piece is
// judged. Pieces break on blank lines, which is where tender listings usually separate.
export function splitIntoChunks(text, max = 1800, cap = 60) {
  const paras = String(text || '').split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let cur = '';
  const push = () => { if (cur.trim()) chunks.push(cur.trim()); cur = ''; };
  for (const p of paras) {
    if (p.length > max) {
      push();
      for (let i = 0; i < p.length; i += max) chunks.push(p.slice(i, i + max));
      continue;
    }
    if (cur && (cur.length + p.length + 2) > max) push();
    cur += (cur ? '\n\n' : '') + p;
  }
  push();
  return chunks.slice(0, cap);
}

// ---------------------------------------------------------------------------

// Award / results emails list tenders that have already been won. Nothing to bid on,
// so they are ignored entirely (no parsing, no tokens).
// e.g. TendersInfo: "View Latest Tender Results - 68 Tenders Won by You & your Competitors"
export const AWARD_SUBJECT = /tender results|tenders? won|won by you|contract awards?|\bawards?\b|\bawarded\b|award notice|winners?\b|attribution d|adjudicaci|adjudica[çc][ãa]o/i;
export function isAwardEmail({ subject = '' } = {}) {
  return AWARD_SUBJECT.test(String(subject));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });

  try {
    // Same shared secret as the change detector.
    const secret = process.env.INGEST_SECRET;
    const headerAuth = (req.headers.authorization || '').replace('Bearer ', '').trim();
    const queryAuth = ((req.query && req.query.key) || '').toString().trim();
    if (!secret || (headerAuth !== secret && queryAuth !== secret)) {
      return res.status(401).json({ error: 'unauthorized' });
    }

    let body = req.body;
    if (body == null) body = {};
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { body = { text: body }; }
    }
    if (Array.isArray(body)) body = body[0] || {};
    if (typeof body !== 'object') body = {};

    // Accept the field names used by the common inbound-email services.
    const subject = body.subject || body.Subject || body.headers?.subject || '';
    const from = body.from || body.From || body.sender || body.envelope?.from || '';
    const rawText = body.text || body['body-plain'] || body.TextBody || body.plain || '';
    const rawHtml = body.html || body['body-html'] || body.HtmlBody || '';

    let content = String(rawText || '').trim();
    if (rawHtml && !PROVIDER_LINK.test(content)) {
      // The plain text has no tender links (common for HTML-only emails): read the HTML.
      const fromHtml = htmlToText(rawHtml);
      if (PROVIDER_LINK.test(fromHtml) || !content) content = fromHtml;
    }

    const host = req.headers.host ? 'https://' + req.headers.host : (process.env.APP_URL || '');
    const send = (payload) =>
      fetch(host + '/api/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + secret },
        body: JSON.stringify(payload),
      }).then((r) => r.json().catch(() => ({})));

    const now = new Date();
    const judge = async (it) => {
      const dl = it.deadline ? parseDeadline(it.deadline) : null;
      if (dl && dl < now) return { id: it.id, expired: true };
      const r = await send({ source: it.source, url: it.url || '', changed_text: it.text });
      return { id: it.id, skipped: !!r.skipped, reason: r.reason || '', score: r.verdict ? r.verdict.score : undefined };
    };

    // --- Step 2 of the two-step protocol: judge items the caller already has ---
    // Sending a 3 MB email again for every chunk of 8 tenders burned through the
    // hosting plan's data-transfer allowance, so the caller now sends the email ONCE
    // (prepare), keeps the small item list, and sends just the items to judge.
    if (Array.isArray(body.items)) {
      const items = body.items.slice(0, 20).filter((it) => it && typeof it.text === 'string' && it.text.trim())
        .map((it) => ({
          id: String(it.id || '').slice(0, 100),
          source: String(it.source || 'Tender email').slice(0, 200),
          url: String(it.url || '').slice(0, 1000),
          deadline: String(it.deadline || '').slice(0, 50),
          key: String(it.key || '').slice(0, 120),
          text: it.text.slice(0, 8000),
        }));
      // Expired tenders are dropped for free; the rest go through the cheap batch
      // pre-screen, and only its survivors get the full (expensive) judgement.
      const live = [], outcomes = [];
      for (const it of items) {
        const dl = it.deadline ? parseDeadline(it.deadline) : null;
        if (dl && dl < now) outcomes.push({ id: it.id, expired: true }); else live.push(it);
      }
      const scr = live.length ? await send({
        screen: live.map((it) => ({ id: it.id, source: it.source, url: it.url, text: it.text, dedupe_key: it.key })),
      }) : { results: {} };
      if (!scr || !scr.results) {
        // Screen unavailable: fall back to judging each one (never lose a tender).
        outcomes.push(...await Promise.all(live.map(judge)));
      } else {
        outcomes.push(...await Promise.all(live.map(async (it) => {
          const sr = scr.results[it.id];
          if (sr && !sr.pass) return { id: it.id, skipped: true, reason: sr.reason };
          const r = await send({ source: it.source, url: it.url, changed_text: it.text, screened: true, fp: sr && sr.fp });
          return { id: it.id, skipped: !!r.skipped, reason: r.reason || '', score: r.verdict ? r.verdict.score : undefined };
        })));
      }
      return res.status(200).json({
        received: true, processed: items.length,
        expired: outcomes.filter((o) => o.expired).length,
        judged: outcomes.filter((o) => o.score !== undefined).length,
        results: outcomes,
      });
    }

    if (isAwardEmail({ subject })) {
      console.log('EMAIL-IN award/results email ignored | ' + subject);
      return res.status(200).json({ received: true, skipped: true, kind: 'award', reason: 'award/results email ignored', total: 0, next: null });
    }

    // --- Turn the email into a list of items (one per tender, or pieces of text) ---
    let kind, items, warning;
    const isTI = isTendersInfoEmail({ from, subject, text: content });
    const isDA = !isTI && isDevAidEmail({ from, subject, text: content });
    if (isTI || isDA) {
      const provider = isTI ? 'TendersInfo' : 'DevelopmentAid';
      kind = provider.toLowerCase();
      const tenders = isTI ? parseTendersInfo(content) : parseDevAid(content);
      console.log('EMAIL-IN ' + provider + ' | tenders found: ' + tenders.length + ' | ' + subject);
      items = tenders.map((t) => ({
        id: t.id, source: provider, deadline: t.Deadline || '',
        // The provider's own tender id: the same tender in two emails is judged once.
        key: t.id ? provider + ':' + t.id : '',
        // TendersInfo links to the original notice, which is free to read.
        url: isTI ? (t.sourceUrl || '') : t.url,
        text: isTI ? tendersInfoToText(t) : tenderToText(t),
      }));
      if (items.length === 0) {
        warning = 'no tenders parsed';
        // The format may have changed. Say so loudly rather than silently losing tenders.
        if (!body.start) {
          await send({
            source: provider + ' (parser)', url: '',
            changed_text: 'PARSER WARNING: a ' + provider + ' email arrived but no tenders could be read from it. ' +
              'The email format may have changed. Subject: ' + subject,
          });
        }
      }
    } else {
      // Any other email: still judged, in pieces, so nothing is cut off.
      content = tidy(content);
      if (!content && !subject) {
        return res.status(200).json({ skipped: true, reason: 'nothing in the email' });
      }
      // Name the sender as the source, so the dashboard shows where it came from.
      const senderName = String(from).replace(/<[^>]*>/g, '').replace(/["']/g, '').trim();
      const domain = (String(from).match(/@([\w.-]+)/) || [])[1] || '';
      const source = 'Tender email: ' + ((senderName || domain || 'Email') + (domain && senderName ? ' (' + domain + ')' : ''));
      kind = 'other';
      const chunks = splitIntoChunks((subject ? subject + '\n\n' : '') + content);
      if (chunks.length > 1) console.log('EMAIL-IN unrecognised layout, judged in ' + chunks.length + ' pieces |', source, '|', subject);
      items = chunks.map((piece, i) => ({
        id: 'part-' + (i + 1), source, url: body.url || '', deadline: '',
        text: (chunks.length > 1 ? '[Part ' + (i + 1) + ' of ' + chunks.length + ' of an email titled "' + subject + '"]\n\n' : '') + piece,
      }));
    }

    // --- Step 1: hand the item list back; the caller sends them in small batches ---
    if (body.prepare) {
      return res.status(200).json({ received: true, kind, total: items.length, items, ...(warning ? { warning, next: null } : {}) });
    }

    // --- Old one-step protocol (kept so an older intake script still works) ---
    if (warning) return res.status(200).json({ received: true, kind, total: 0, next: null, warning });
    const start = Math.max(0, parseInt(body.start, 10) || 0);
    const limit = Math.min(20, Math.max(1, parseInt(body.limit, 10) || 8));
    const slice = items.slice(start, start + limit);
    const outcomes = await Promise.all(slice.map(judge));
    const nextStart = start + slice.length;
    return res.status(200).json({
      received: true, kind, total: items.length, start, processed: slice.length,
      expired: outcomes.filter((o) => o.expired).length,
      next: nextStart < items.length ? nextStart : null,
      results: outcomes,
    });
  } catch (e) {
    // Inbound mail services retry on errors, so always answer 200.
    return res.status(200).json({ skipped: true, reason: 'email-in error', detail: String(e.message || e) });
  }
}
