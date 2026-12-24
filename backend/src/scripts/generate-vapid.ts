/**
 * Explicit one-time VAPID key generator for local/production Web Push setup.
 * Never invoked automatically at server startup (rotating keys invalidates existing subscriptions).
 *
 * Run: npm --workspace=backend run push:vapid
 */
import * as webpush from 'web-push';

const keys = webpush.generateVAPIDKeys();
console.log('# Add these to backend/.env (ignored by Git). Never commit VAPID_PRIVATE_KEY!');
console.log(`VAPID_PUBLIC_KEY=${keys.publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${keys.privateKey}`);
console.log('VAPID_SUBJECT=mailto:admin@example.com');
console.log('PUSH_ENABLED=true');
