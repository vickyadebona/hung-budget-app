export const money = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

export async function api<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong');
  return data as T;
}

export interface SyncOutcome { item: string; name: string; ok: boolean; error?: string }

/** A sentence naming the banks that did not refresh, or null when every bank did. */
export function syncProblem(results: SyncOutcome[]): string | null {
  const bad = results.filter((r) => !r.ok);
  if (bad.length === 0) return null;
  return `Could not refresh ${bad.map((b) => b.name).join(', ')}${bad[0].error ? `: ${bad[0].error}` : ''}. The other numbers are up to date.`;
}
