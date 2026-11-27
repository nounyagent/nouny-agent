// Checks the third-party contracts and APIs that the NOUNY website uses on Robinhood Chain,
// against config/integrations.json. Read-only: no keys, no transactions, no dependencies (Node.js 20+).
//   npm run check:integrations
//   ROBINHOOD_RPC_URL=https://... npm run check:integrations
const cfg = require('../config/integrations.json');

const RPC = process.env.ROBINHOOD_RPC_URL || 'https://robinhood.drpc.org';
const SEL = {
  name: '0x06fdde03', symbol: '0x95d89b41', decimals: '0x313ce567', asset: '0x38d52e0f',
  totalAssets: '0x01e1d114', getReserveTokensAddresses: '0xd2493b6c',
};

let id = 0;
async function rpc(method, params) {
  const res = await fetch(RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  const j = await res.json();
  if (j.error) throw new Error(j.error.message || 'RPC error');
  return j.result;
}
const call = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
const pad = (a) => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const word = (hex, i = 0) => hex.slice(2 + i * 64, 2 + (i + 1) * 64);
const toAddr = (hex, i = 0) => '0x' + word(hex, i).slice(24);
const toUint = (hex, i = 0) => BigInt('0x' + (word(hex, i) || '0'));
function toStr(hex, i = 0) {
  const off = Number(toUint(hex, i)) * 2;
  const len = Number(BigInt('0x' + hex.slice(2 + off, 2 + off + 64)));
  return Buffer.from(hex.slice(2 + off + 64, 2 + off + 64 + len * 2), 'hex').toString();
}
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const resolve = (a) => (a === 'usdg' ? cfg.usdg.address : a);

let failed = 0;
function report(ok, label, detail) {
  if (!ok) failed++;
  console.log(`${ok ? 'OK  ' : 'FAIL'}  ${label.padEnd(26)} ${detail}`);
}
async function check(label, fn) {
  try {
    const [ok, detail] = await fn();
    report(ok, label, detail);
  } catch (e) {
    report(false, label, e.message);
  }
}
async function hasCode(addr) {
  const code = await rpc('eth_getCode', [addr, 'latest']);
  return code && code !== '0x';
}

async function main() {
  const chainId = Number(await rpc('eth_chainId', []));
  console.log(`Robinhood Chain via ${RPC} (chain ${chainId}, block ${Number(await rpc('eth_blockNumber', []))})\n`);
  report(chainId === cfg.chainId, 'chain', `expected ${cfg.chainId}, got ${chainId}`);

  // USDG: symbol, decimals, and the EIP-712 domain x402 payments are signed against.
  await check('USDG', async () => {
    const u = cfg.usdg.address;
    const [sym, dec, name] = await Promise.all([call(u, SEL.symbol), call(u, SEL.decimals), call(u, SEL.name)]);
    const s = toStr(sym), d = Number(toUint(dec)), n = toStr(name);
    return [s === cfg.usdg.symbol && d === cfg.usdg.decimals && n === cfg.x402.eip712.name, `${s}, ${d} decimals, name "${n}"`];
  });

  // ERC-4626 vaults on the Earn page: the share symbol and the underlying asset.
  for (const v of cfg.vaults) {
    await check(`${v.protocol} vault`, async () => {
      const [sym, asset, ta] = await Promise.all([call(v.address, SEL.symbol), call(v.address, SEL.asset), call(v.address, SEL.totalAssets)]);
      const s = toStr(sym), a = toAddr(asset), want = resolve(v.asset);
      return [s === v.symbol && same(a, want), `${s}, asset ${a}${same(a, want) ? '' : ` (expected ${want})`}, totalAssets ${toUint(ta) > 0n ? '> 0' : '0'}`];
    });
  }

  // Mellow rUSDG: the share token and both queues pointing at USDG.
  const m = cfg.mellow;
  await check('Mellow rUSDG', async () => {
    const s = toStr(await call(m.share.address, SEL.symbol));
    return [s === m.share.symbol, s];
  });
  for (const [label, q] of [['Mellow deposit queue', m.depositQueue], ['Mellow redeem queue', m.redeemQueue]]) {
    await check(label, async () => {
      const a = toAddr(await call(q.address, SEL.asset));
      return [same(a, resolve(q.asset)), `asset ${a}`];
    });
  }
  for (const [label, a] of [['Mellow oracle', m.oracle], ['Mellow risk manager', m.riskManager]]) {
    await check(label, async () => [await hasCode(a), a]);
  }

  // LayerBank: the pool exists and the data provider lists a USDG reserve.
  await check('LayerBank pool', async () => [await hasCode(cfg.layerbank.pool), cfg.layerbank.pool]);
  await check('LayerBank USDG reserve', async () => {
    const r = await call(cfg.layerbank.dataProvider, SEL.getReserveTokensAddresses + pad(cfg.usdg.address));
    const lToken = toAddr(r, 0);
    return [!/^0x0+$/.test(lToken), `supply token ${lToken}`];
  });

  // Pendle PT-USDG used for the fixed rate.
  await check('Pendle PT', async () => {
    const p = cfg.pendle.pt;
    const [sym, dec] = await Promise.all([call(p.address, SEL.symbol), call(p.address, SEL.decimals)]);
    return [toStr(sym) === p.symbol && Number(toUint(dec)) === p.decimals, `${toStr(sym)}, ${Number(toUint(dec))} decimals`];
  });

  // Merkl rewards distributor read on Portfolio.
  await check('Merkl distributor', async () => [await hasCode(cfg.merkl.distributor), cfg.merkl.distributor]);

  // x402: the receivers the website accepts. The site refuses any other payTo, and any amount above maxPerRequest.
  for (const [svc, addr] of Object.entries(cfg.x402.payTo)) {
    report(/^0x[0-9a-fA-F]{40}$/.test(addr), `x402 payTo ${svc}`, `${addr} (max ${cfg.x402.maxPerRequest} USDG per request)`);
  }

  // Public APIs the site reads in the browser.
  for (const a of cfg.apis) {
    await check(`API ${a.id}`, async () => {
      const res = await fetch(a.url, { headers: { accept: 'application/json' } });
      let extra = '';
      if (a.id === 'lighter' && res.ok) {
        const j = await res.json();
        extra = `, ${(j.order_book_details || []).length} perp and ${(j.spot_order_book_details || []).length} spot markets`;
      }
      return [res.ok, `HTTP ${res.status}${extra}`];
    });
  }

  console.log(failed ? `\n${failed} check(s) failed.` : '\nAll integrations check out.');
  if (failed) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
