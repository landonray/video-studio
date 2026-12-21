// A second brand for tests: "Night", official, private (owners only) and with no captions style, so
// it can't be used for shorts. The shipped seed migration only makes the shared "Example" brand.
import { brands, brandVersions } from '../../shared/schema';
import type { Db } from '../../server/db';

export const NIGHT = 'night';
export const NIGHT_FRAME = '# Night look\n';

export async function seedNightBrand(db: Db): Promise<void> {
  const [b] = await db.insert(brands).values({ slug: NIGHT, name: 'Night', official: true, private: true }).returning();
  await db.insert(brandVersions).values({ brandId: b.id, version: 1, frameMd: NIGHT_FRAME, captions: null, sourceNotes: 'Test fixture brand.' });
}
