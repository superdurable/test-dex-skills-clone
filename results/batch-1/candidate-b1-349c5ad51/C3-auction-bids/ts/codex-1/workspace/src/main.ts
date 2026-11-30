import { createController } from './controller.js';
const controller = await createController(process.env.DEX_SERVER ?? '127.0.0.1:8803');
console.log('Auction worker registered');
process.on('SIGINT', async () => { await controller.stop(); process.exit(0); });
process.on('SIGTERM', async () => { await controller.stop(); process.exit(0); });
