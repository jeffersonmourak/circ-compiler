import type { DomainResult, ToolDescriptor } from '../playground-contract.ts';
import type { CompilerIdentity, HelpInput } from '../knowledge-contract.ts';

export const helpDescriptor: ToolDescriptor = {
  name: 'circ_help',
  description: 'Search and read the shipped circ reference, compiler diagnostics, and complete examples. Lookup is read-only and does not change the active project. search takes a query and returns up to `limit` matches (5 by default, 10 at most) with their ids. read takes an id and returns up to 4096 characters of the record from `offset`; a longer record is read on with the `nextOffset` it returns. example takes the id of an example and returns its whole project.',
  inputSchema: {
    type: 'object', properties: {
      action: { type: 'string', enum: ['search', 'read', 'example'] },
      query: { type: 'string', description: 'search: the words to look for, up to 512 characters.' },
      kind: { type: 'string', description: 'search: keep only "reference", "diagnostic" or "example" records.' },
      limit: { type: 'number', description: 'search: how many matches to return, a whole number from 1 to 10. Default 5.' },
      cursor: { type: 'string', description: 'search: the nextCursor of the page before, for the next matches.' },
      id: { type: 'string', description: 'read and example: the id of a record, as search returns it.' },
      offset: { type: 'number', description: 'read: where to start, in characters. Default 0. Use the nextOffset of the chunk before.' },
      maxCodeUnits: { type: 'number', description: 'read: how many characters to return, a whole number from 2 to 4096. Default 4096, which is also the most: leave it out to get as much as one call can give.' },
      expectedCorpusId: { type: 'string' },
    }, required: ['action'], additionalProperties: false,
  }, readOnly: true,
};

export interface HelpToolOptions { manifestUrl: string; corpusId: string; compilerIdentity: () => Partial<CompilerIdentity> | null; }
export function helpHandler(options: HelpToolOptions): (input: Record<string, unknown>) => Promise<DomainResult<unknown>> {
  let client: import('../knowledge-client.ts').KnowledgeClient | null = null;
  const invalid = (message: string): DomainResult<never> => ({ ok: false, error: { code: 'INVALID_ARGUMENT', message, retryable: false } });
  return async (input) => {
    const action = input.action;
    if (action !== 'search' && action !== 'read' && action !== 'example') return invalid('action must be search, read, or example.');
    const allowed = action === 'search' ? ['action', 'query', 'kind', 'limit', 'cursor', 'expectedCorpusId'] : action === 'read' ? ['action', 'id', 'offset', 'maxCodeUnits', 'expectedCorpusId'] : ['action', 'id', 'expectedCorpusId'];
    if (Object.keys(input).some((key) => !allowed.includes(key))) return invalid('The input includes fields for another help action.');
    if ((action === 'search' && typeof input.query !== 'string') || (action !== 'search' && typeof input.id !== 'string')) return invalid(action === 'search' ? 'search requires query.' : `${action} requires id.`);
    client ??= new (await import('../knowledge-client.ts')).KnowledgeClient(options);
    if (action === 'search') return client.search(input as HelpInput & { action: 'search' });
    if (action === 'read') return client.read(input as HelpInput & { action: 'read' });
    return client.example(input as HelpInput & { action: 'example' });
  };
}
