import { createController } from './controller.js';
const controller = await createController(process.env.DEX_SERVER_ADDRESS);
console.log('Dex worker ready. Import createController from controller.js to start and interact with applications.');
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { controller.close().then(() => process.exit(0)).catch(console.error); });
