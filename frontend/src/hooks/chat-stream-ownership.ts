export function ownsChatStream(
  mounted: boolean,
  activeClientRequestId: string | null | undefined,
  clientRequestId: string,
): boolean {
  return mounted && activeClientRequestId === clientRequestId
}
