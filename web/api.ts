/** The server does not know who is asking, usually because the visit has expired. */
export class SignedOut extends Error {}

export async function api<T>(path: string, body?: object): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api${path}`, body && {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
  } catch {
    throw new Error('The server is not answering. Check that it is running, then try again.')
  }
  const data = await res.json().catch(() => null)
  if (res.status === 401) throw new SignedOut('Your visit has ended. Choose who you want to be to start again.')
  if (!res.ok || data === null) throw new Error(data?.error ?? 'The server is not answering. Check that it is running, then try again.')
  return data
}
