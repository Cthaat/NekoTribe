export function lexicalQuery(input: string): { phrase: string; tokens: string[] } | null;
export function lexicalStatement(authorized: string, input: string, limit: number): {
  sql: string;
  binds: Record<string, string | number>;
} | null;
