import { randomUUID } from 'node:crypto';
import { openController } from './controller.js';

const controller = await openController(process.env.DEX_SERVER_ADDRESS ?? '127.0.0.1:8801');
try {
  const id = await controller.startOrder(randomUUID(), { photos: [
    { photoId: 'photo-1', printSize: '4x6', paperType: 'glossy' },
    { photoId: 'photo-2', printSize: '8x10', paperType: 'matte' },
  ] });
  console.log('Started', id);
  await controller.waitForOrder(id, 30_000);
  console.log(JSON.stringify(await controller.readOrder(id), null, 2));
} finally { await controller.close(); }
