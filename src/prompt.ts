export class PromptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PromptError';
  }
}

const ROLE_LABELS: Record<string, string> = {
  system: 'System',
  developer: 'System',
  user: 'User',
  assistant: 'Assistant',
};

function extractContent(content: unknown, index: number): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    throw new PromptError(`messages[${index}].content must be a string, array of text parts, or null`);
  }
  const parts: string[] = [];
  for (let p = 0; p < content.length; p++) {
    const part = content[p] as { type?: unknown; text?: unknown } | null;
    if (part === null || typeof part !== 'object') {
      throw new PromptError(`messages[${index}].content[${p}] must be an object`);
    }
    if (part.type !== 'text' && part.type !== 'input_text') {
      throw new PromptError(`Unsupported content part type "${String(part.type)}": only text parts are supported`);
    }
    if (typeof part.text !== 'string') {
      throw new PromptError(`messages[${index}].content[${p}].text must be a string`);
    }
    parts.push(part.text);
  }
  return parts.join('\n');
}

export function buildPrompt(messages: unknown): string {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new PromptError('messages must be a non-empty array');
  }
  const blocks: Array<{ role: string; text: string }> = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as { role?: unknown; content?: unknown } | null;
    if (msg === null || typeof msg !== 'object') {
      throw new PromptError(`messages[${i}] must be an object`);
    }
    const role = msg.role;
    if (typeof role !== 'string' || !(role in ROLE_LABELS)) {
      throw new PromptError(`Unsupported message role "${String(role)}"`);
    }
    blocks.push({ role: ROLE_LABELS[role]!, text: extractContent(msg.content, i) });
  }
  if (blocks.length === 1 && blocks[0]!.role === 'User') {
    return blocks[0]!.text;
  }
  return blocks
    .filter((b) => b.text.trim() !== '')
    .map((b) => `${b.role}: ${b.text}`)
    .join('\n\n');
}
