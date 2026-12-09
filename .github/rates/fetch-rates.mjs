// Collects exchange rates for Kopek into one small JSON file the app can read:
//
//   node fetch-rates.mjs rates.json
//
// - The Central Bank of Armenia's official USD rate (api.cba.am), today's and past days'.
// - What banks buy and sell dollars for, from rate.am (shown in the app for reference).
//
// It runs in a scheduled GitHub job (scripts/rates-workflow.yml), because browsers are not
// allowed to read these sites directly. The file keeps the previous run's history, so each run
// only asks for days it doesn't have yet. No user data is involved: it only reads public rates.
import { readFile, writeFile } from 'node:fs/promises';

const output = process.argv[2] ?? 'rates.json';

/** Days of Central Bank history kept, and how many missing days one run may look up. */
const HistoryDays = 400;
const LookupsPerRun = 60;

const plausible = (value) => Number.isFinite(value) && value > 50 && value < 5000;
const dayKey = (date) => date.toISOString().slice(0, 10);

async function cba(method, body = '') {
  const response = await fetch('https://api.cba.am/exchangerates.asmx', {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      SOAPAction: `"http://www.cba.am/${method}"`,
    },
    body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${method} xmlns="http://www.cba.am/">${body}</${method}></soap:Body></soap:Envelope>`,
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`cba.am ${method}: HTTP ${response.status}`);
  const xml = await response.text();
  const date = /<CurrentDate>(\d{4}-\d{2}-\d{2})/.exec(xml)?.[1];
  const usd = Number(/<ISO>USD<\/ISO><Amount>1<\/Amount><Rate>([\d.]+)</.exec(xml)?.[1]);
  if (!date || !plausible(usd)) throw new Error(`cba.am ${method}: no USD rate`);
  return { date, usd };
}

/**
 * Banks' dollar rates from rate.am's bank list. The page has no API; its data sits in the
 * page as JSON objects like "USD":{"CASH":{"buy":"358","sell":"360"},"CLEARING":{...}}.
 */
function parseRateAm(html) {
  const text = html.replaceAll('\\"', '"');
  const banks = [];
  let at = 0;
  while ((at = text.indexOf('"USD":{', at)) !== -1) {
    const start = at + '"USD":'.length;
    let depth = 0;
    let end = start;
    for (; end < text.length; end++) {
      if (text[end] === '{') depth++;
      else if (text[end] === '}' && --depth === 0) break;
    }
    at = end;
    try {
      const rates = JSON.parse(text.slice(start, end + 1));
      const pick = (kind) => {
        const buy = Number(rates?.[kind]?.buy);
        const sell = Number(rates?.[kind]?.sell);
        return plausible(buy) && plausible(sell) && buy <= sell ? { buy, sell } : null;
      };
      const cash = pick('CASH');
      const noncash = pick('CLEARING');
      if (cash || noncash) banks.push({ cash, noncash });
    } catch {
      // A reference to data elsewhere in the page, not the rates themselves.
    }
  }
  return banks;
}

function summarize(banks, kind) {
  const list = banks.map((bank) => bank[kind]).filter(Boolean);
  if (list.length < 3) return null;
  const round = (value) => Math.round(value * 100) / 100;
  const average = (values) => round(values.reduce((sum, value) => sum + value, 0) / values.length);
  return {
    buy: average(list.map((rate) => rate.buy)),
    sell: average(list.map((rate) => rate.sell)),
    bestBuy: Math.max(...list.map((rate) => rate.buy)),
    bestSell: Math.min(...list.map((rate) => rate.sell)),
    banks: list.length,
  };
}

async function rateAm() {
  const response = await fetch('https://www.rate.am/en/armenian-dram-exchange-rates/banks', {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KopekRates/1.0)' },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`rate.am: HTTP ${response.status}`);
  const banks = parseRateAm(await response.text());
  const cash = summarize(banks, 'cash');
  const noncash = summarize(banks, 'noncash');
  if (!cash && !noncash) throw new Error('rate.am: no bank rates found');
  return { source: 'rate.am', cash, noncash };
}

async function main() {
  let previous = {};
  try {
    previous = JSON.parse(await readFile(output, 'utf8'));
  } catch {
    // First run.
  }
  const history = { ...(previous.history ?? {}) };
  const result = { ...previous, updatedAt: new Date().toISOString() };
  const problems = [];

  try {
    const latest = await cba('ExchangeRatesLatest');
    result.cba = latest;
    history[latest.date] = latest.usd;
  } catch (error) {
    problems.push(error.message);
  }

  // Fill in past days the file doesn't have yet (weekends get the Friday rate).
  const today = new Date();
  let lookups = 0;
  for (let back = 1; back < HistoryDays && lookups < LookupsPerRun; back++) {
    const day = dayKey(new Date(today.getTime() - back * 86400000));
    if (history[day]) continue;
    lookups++;
    try {
      const rate = await cba('ExchangeRatesByDate', `<date>${day}T00:00:00</date>`);
      history[day] = rate.usd;
    } catch (error) {
      problems.push(`${day}: ${error.message}`);
    }
  }
  const oldest = dayKey(new Date(today.getTime() - HistoryDays * 86400000));
  result.history = Object.fromEntries(
    Object.entries(history)
      .filter(([day]) => day >= oldest)
      .sort(([a], [b]) => a.localeCompare(b))
  );

  try {
    result.banks = { ...(await rateAm()), updatedAt: result.updatedAt };
  } catch (error) {
    problems.push(error.message);
  }

  await writeFile(output, JSON.stringify(result, null, 1) + '\n');
  console.log(
    `CBA ${result.cba?.date} $1 = ${result.cba?.usd} ֏; ${Object.keys(result.history).length} days; ` +
      `rate.am cash ${result.banks?.cash?.buy}/${result.banks?.cash?.sell} (${result.banks?.cash?.banks} banks)`
  );
  for (const problem of problems) console.warn(`warning: ${problem}`);
  if (!result.cba) process.exitCode = 1;
}

await main();
