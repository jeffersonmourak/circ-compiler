// The Terms of use and the Privacy policy: that they carry the version the
// service is asked to agree to, and that the numbers in them are the system's.
import { describe, expect, test } from 'bun:test';
import { CONTACT, LEGAL, LEGAL_VERSION, OPERATOR, PRIVACY, TERMS, type LegalDocument } from '../src/content/legal.ts';
import { ACCOUNT_TEXT, BACKUP_DAYS } from '../src/scripts/agent/account.ts';
import { POLICY_VERSION } from '../src/scripts/agent/account-protocol.ts';

const words = (document: LegalDocument): string => [document.title, ...document.intro, ...document.sections.flatMap((section) => [section.heading, ...[...(section.paragraphs ?? []), ...(section.after ?? [])].map((parts) => parts.map((part) => (typeof part === 'string' ? part : part.text)).join('')), ...(section.list ?? [])])].join('\n');
const links = (document: LegalDocument): string[] => document.sections.flatMap((section) => [...(section.paragraphs ?? []), ...(section.after ?? [])].flat().flatMap((part) => (typeof part === 'string' ? [] : [part.href])));

describe('the two texts', () => {
  test('both carry the version a sign-up agrees to, and say so once', () => {
    expect(LEGAL_VERSION).toBe(POLICY_VERSION);
    for (const document of LEGAL) expect(words(document).split(`This is version ${POLICY_VERSION}.`)).toHaveLength(2);
    expect(LEGAL.map((document) => document.slug)).toEqual(['terms', 'privacy']);
  });

  test('the privacy policy names the operator, the address, the processors and the country, and its numbers are the system’s', () => {
    const text = words(PRIVACY);
    expect(text).toContain(`The agent is run by ${OPERATOR}.`);
    expect(text).toContain(CONTACT);
    for (const name of ['GitHub', 'Google', 'Anthropic', 'PostHog', 'Fly.io', 'Tigris', 'United States']) expect(text).toContain(name);
    expect(text).toContain(`for about ${BACKUP_DAYS} days`);
    expect(text).toContain('A sign-in lasts 30 days.');
    expect(text).toContain('uses your IP address, in memory only, to limit sign-in attempts, and does not store or log it');
    expect(text).toContain('kept for 12 months');
    // A suspension's time and reason are kept, are in the download, and go with the account.
    expect(text).toContain('If an account is suspended or restored, it keeps the time and the reason.');
    expect(text).toContain('The download includes each time your account was suspended or restored, with the reason.');
    expect(text).toContain('usage records and any history of suspension are removed at once');
    // The version is the one already agreed to: this was added before anyone but the operator had agreed.
    expect(LEGAL_VERSION).toBe('2026-12');
    expect(text).toContain('It never sends the text of a message.');
    expect(text).toContain('on the basis of your consent');
    // What goes to the model links the agreement it is processed under, not a consumer policy.
    expect(links(PRIVACY)).toEqual([`mailto:${CONTACT}`, 'https://www.anthropic.com/legal/commercial-terms']);
  });

  test('the terms say who provides the agent, the age, what abuse is, and whose policy applies to the model', () => {
    const text = words(TERMS);
    expect(text).toContain(`The agent is provided by ${OPERATOR}.`);
    expect(text.split('aged 13 and over')).toHaveLength(2);
    expect(TERMS.intro).toContain('The agent is for people aged 13 and over.');
    expect(TERMS.sections.find((section) => section.heading === 'What the agent is for')?.list).toHaveLength(3);
    expect(text).toContain('for good, without notice');
    expect(text).toContain('deleting it does not lift the suspension');
    expect(links(TERMS)).toEqual(['https://www.anthropic.com/legal/aup', 'privacy', 'privacy']);
    // The address is given once, in the policy.
    expect(text).not.toContain(CONTACT);
    expect(text).not.toMatch(/governing law|governed by/i);
  });

  test('every sentence ends, and the panel’s own lines do not contradict the policy', () => {
    for (const document of LEGAL) for (const line of words(document).split('\n').filter((line) => line.length > 40)) expect(line).toMatch(/[.;:]$/);
    expect(ACCOUNT_TEXT.analytics).toContain('Never the text of a message.');
    expect(ACCOUNT_TEXT.legal.version(POLICY_VERSION)).toBe(`version ${POLICY_VERSION}`);
  });
});
