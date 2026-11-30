/** Remote browser launches are not part of the privacy edition.
 * Settings display the external destination as text for manual navigation.
 */
export async function openExternalUrl(_url: string): Promise<void> {
  throw new Error("External browser launches are disabled in the privacy edition.");
}
