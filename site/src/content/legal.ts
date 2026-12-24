// The Terms of use and the Privacy policy of the hosted agent, as the pages
// /terms and /privacy show them and as the panel links to them.
//
// Both carry one version, POLICY_VERSION: a change to either text is a change
// of that version, and the service then asks every account to agree again
// (see src/scripts/agent/account-protocol.ts). The numbers in the text are
// the system's own: 7 days is BACKUP_DAYS, 30 days is the service's session,
// 12 months is its suspension record.
import { POLICY_VERSION } from '../scripts/agent/account-protocol.ts';
import { BACKUP_DAYS } from '../scripts/agent/account.ts';

/** A run of text, or a link inside it. */
export type Inline = string | { text: string; href: string };
export interface LegalSection { heading: string; paragraphs?: Inline[][]; list?: string[]; after?: Inline[][] }
export interface LegalDocument { slug: 'terms' | 'privacy'; title: string; description: string; intro: string[]; sections: LegalSection[] }

export const LEGAL_VERSION = POLICY_VERSION;
export const OPERATOR = 'Jefferson Oliveira';
export const CONTACT = 'jeffersonmourak+circ@gmail.com';
const p = (...parts: Inline[]): Inline[] => parts;

export const PRIVACY: LegalDocument = {
  slug: 'privacy',
  title: 'Privacy: the circ agent',
  description: 'What the circ agent collects, where it goes, and what happens when you delete your account.',
  intro: ['The playground works without an account and sends nothing about you anywhere. This page covers the agent, which needs a sign-in.'],
  sections: [
    { heading: 'Who is responsible', paragraphs: [p(`The agent is run by ${OPERATOR}. Questions and requests go to `, { text: CONTACT, href: `mailto:${CONTACT}` }, '.')] },
    { heading: 'Sign-in', paragraphs: [p('You sign in with GitHub or Google. They give circ your name, your verified email address and your account id with them, and they learn that you signed in to circ. circ never sees your password. circ keeps the name and address as they were when you first signed in. The server uses your IP address, in memory only, to limit sign-in attempts, and does not store or log it; Fly.io’s network sees it, as any host’s does.')] },
    { heading: 'What goes to the model', paragraphs: [p('Your messages, the project files the agent reads and the results of the tools it runs are sent to Anthropic. Anthropic processes this content to provide the model, under ', { text: 'its agreement with the operator of this service', href: 'https://www.anthropic.com/legal/commercial-terms' }, '.')] },
    { heading: 'What circ’s server keeps', paragraphs: [p('Your email address, your name as GitHub or Google gives it, which of the two you signed in with, and counts: tokens, cost and the number of messages each day. If an account is suspended or restored, it keeps the time and the reason. It keeps no prompts, replies or project files. Chats and projects stay in your browser.')] },
    { heading: 'How long', paragraphs: [p('What the server keeps about you, it keeps for as long as the account exists. A sign-in lasts 30 days. Totals across all accounts, which name nobody, are kept.')] },
    { heading: 'Cookies', paragraphs: [p('One keeps you signed in. Another lasts a few minutes while you sign in. There are no advertising or tracking cookies.')] },
    { heading: 'Analytics', paragraphs: [p('For each model call the server sends PostHog the token counts, the names of the tools used and how the call ended. It never sends the text of a message. The events are filed under a name that cannot be traced to your account without circ’s own key.')] },
    { heading: 'Limits', paragraphs: [p('The free plan has a daily count of messages and a monthly allowance. The counts above exist to enforce them.')] },
    { heading: 'Where data is processed', paragraphs: [p('The server runs on Fly.io, and its backups are stored with Tigris, the storage service Fly.io provides. Fly.io, Tigris, Anthropic and PostHog process this data in the United States.')] },
    { heading: 'Legal basis', paragraphs: [p('We process your data on the basis of your consent, which you give before you sign in. You can withdraw it at any time by deleting your account.')] },
    { heading: 'Your rights', paragraphs: [p('You can see what the server holds about you and download it, under Account. The download includes each time your account was suspended or restored, with the reason. You can delete your account there too. To correct something, or for anything the page does not do, write to the address above.')] },
    {
      heading: 'When you delete your account',
      paragraphs: [p('The account, its sign-ins, sessions, usage records and any history of suspension are removed at once. Three things remain:')],
      list: [
        'What you used this month, as three numbers under a keyed hash with no email or name, until the monthly allowance next renews. A new account made before then starts from them.',
        `Backups of the database, for about ${BACKUP_DAYS} days.`,
        'Analytics events already sent to PostHog. They hold counts and outcomes only, and once the account and its backups are gone nothing links them to you.',
      ],
      after: [p('If the account was suspended, the fact that it was is also kept for 12 months, under a keyed hash with no email or name, so that a new account does not lift the suspension.')],
    },
    { heading: 'Changes', paragraphs: [p(`If this policy changes, the agent asks you to agree again before it goes on. This is version ${LEGAL_VERSION}.`)] },
  ],
};

export const TERMS: LegalDocument = {
  slug: 'terms',
  title: 'Terms of use: the circ agent',
  description: 'The terms on which the circ agent is provided.',
  intro: [
    'These terms cover the agent in the circ playground. The playground itself needs no account and is not covered here.',
    'The agent is for people aged 13 and over.',
  ],
  sections: [
    { heading: 'Who provides it', paragraphs: [p(`The agent is provided by ${OPERATOR}.`)] },
    { heading: 'Free, and as it is', paragraphs: [p('The agent is free. It is provided as is, with no promise that it will be available, and no promise that what it writes is correct. It can be wrong about a circuit. Check its work before you rely on it.')] },
    { heading: 'Limits', paragraphs: [p('An account has a daily count of messages and a monthly allowance. The free service as a whole has a monthly budget, and when that is spent the agent stops for everyone until it renews. These limits may change.')] },
    {
      heading: 'What the agent is for',
      paragraphs: [p('The agent is for writing, reading and fixing circuits in the playground. The following count as abuse:')],
      list: ['driving it with a script or another program instead of using it yourself;', 'working around the limits, for example with more than one account;', 'using it for anything other than circuits.'],
    },
    { heading: 'Suspension and shutdown', paragraphs: [p('An account that abuses the agent may be suspended. A suspended account can still sign in, download its data and delete itself, and deleting it does not lift the suspension. The agent may be switched off for everyone, for a time or for good, without notice.')] },
    { heading: 'Your projects', paragraphs: [p('Your projects are yours. They stay in your browser, and you are responsible for what you build with them and for what you do with what the agent writes.')] },
    { heading: 'The model', paragraphs: [p('The model is provided by Anthropic, and ', { text: 'Anthropic’s usage policy', href: 'https://www.anthropic.com/legal/aup' }, ' applies to what you ask of it.')] },
    { heading: 'Privacy', paragraphs: [p('What is collected, and what happens when you delete your account, is in the ', { text: 'Privacy policy', href: 'privacy' }, '.')] },
    { heading: 'Changes', paragraphs: [p(`These terms carry the same version as the Privacy policy. If either changes, the agent asks you to agree again before it goes on. This is version ${LEGAL_VERSION}.`)] },
    { heading: 'Contact', paragraphs: [p('Questions go to the address in the ', { text: 'Privacy policy', href: 'privacy' }, '.')] },
  ],
};

export const LEGAL: readonly LegalDocument[] = [TERMS, PRIVACY];
