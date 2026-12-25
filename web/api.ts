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
  if (!res.ok || data === null) throw new Error(data?.error ?? 'The server is not answering. Check that it is running, then try again.')
  return data
}

const dateTime = new Intl.DateTimeFormat('en-CA', {
  month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'UTC',
})
export const showTime = (iso: string) => dateTime.format(new Date(iso))
