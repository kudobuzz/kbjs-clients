// Stands in for the Kudobuzz API: answers with the status in ?status=
function fakeApiError(request: Request) {
  const status = Number(new URL(request.url).searchParams.get('status') || 500)
  return Response.json({ error: { message: `Fake API error ${status}`, code: `E_FAKE_${status}` } }, { status })
}

export const GET = fakeApiError
export const POST = fakeApiError
