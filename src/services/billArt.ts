import bandUrl from '../assets/bill-band.jpg?inline'

/**
 * The carpet band that runs across the top of the bill.
 *
 * A printed pad carries a picture of the shop's own room above the shop's
 * name. Here it is the shop's own carpet. The file is bundled as a data URI
 * (`?inline`) rather than fetched, because a bill must draw with no network
 * at all — and a fetch of a missing file would silently drop the band.
 */

const cached: string | null = typeof bandUrl === 'string' && bandUrl.startsWith('data:') ? bandUrl : null

export async function billBandImage(): Promise<string | null> {
  return cached
}
