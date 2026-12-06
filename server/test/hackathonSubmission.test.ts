import { describe, expect, it } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { verifyMessage } from 'viem';
import { minerAnswers, signedMessage } from '../src/hackathon/submission.js';

describe('hackathon submission', () => {
  it('builds the signed message in the documented line order', () => {
    const m = signedMessage({ action: 'submit', track: 'MINER', item: '6262', account: '0xabc', issued: new Date('2026-12-06T21:00:00Z') });
    expect(m.split('\n')).toEqual(['Telegraph Hackathon S2', 'Action: submit', 'Track: MINER', 'Item: 6262', 'Account: 0xabc', 'Issued: 2026-12-06T21:00:00.000Z']);
  });

  it('a personal_sign signature over the message verifies against the signer only', async () => {
    const acct = privateKeyToAccount(generatePrivateKey());
    const message = signedMessage({ action: 'submit', track: 'MINER', item: '6262', account: acct.address });
    const signature = await acct.signMessage({ message });
    expect(await verifyMessage({ address: acct.address, message, signature })).toBe(true);
    expect(await verifyMessage({ address: '0x6a66533af4e2edd299a097310df7f8e0935fb510', message, signature })).toBe(false);
  });

  it('miner answers have every required field, https links only, and no secrets', () => {
    const a = minerAnswers();
    for (const k of ['projectName', 'githubUrl', 'accessUrl', 'howToRun', 'evidence', 'publicSummary', 'missions', 'details'] as const) expect(a[k]).toBeTruthy();
    expect(a.missions).toEqual(['exchange']);
    expect(a.githubUrl).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+$/);
    expect(typeof a.details.pairs).toBe('string');
    for (const u of [a.githubUrl, a.accessUrl, a.liveUrl, ...a.contentLinks]) expect(u).toMatch(/^https:\/\//);
    expect(JSON.stringify(a)).not.toMatch(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])|api[_-]?key=/i);
  });
});
