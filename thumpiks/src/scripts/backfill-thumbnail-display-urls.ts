import 'dotenv/config';
import { backfillThumbnailDisplayImageUrls } from '../modules/thumbnail/thumbnail-backfill.service';

async function main(): Promise<void> {
  const controller = new AbortController();
  const handleSignal = () => {
    controller.abort();
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  try {
    const result = await backfillThumbnailDisplayImageUrls({
      signal: controller.signal,
    });
    console.log(
      JSON.stringify({
        event: 'thumbnail_display_image_url_backfill',
        ...result,
      })
    );
  } finally {
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
  }
}

main().catch(error => {
  console.error(
    'Failed to backfill Thumbnail.displayImageUrl:',
    error instanceof Error ? error.message : String(error)
  );
  process.exit(1);
});
