// Disposable-world integration driver. It never receives a model credential.
import { createRequire } from 'node:module';
const require = createRequire(`${process.cwd()}/package.json`);
const mineflayer = require('mineflayer');
const [target, message, holdText = '5'] = process.argv.slice(2);
if (!/^[A-Za-z0-9_]{1,16}$/.test(target ?? '') || !message || message.length > 250) {
    throw new Error('Expected target, one bounded Minecraft DM, and optional hold seconds');
}
const hold = Number(holdText);
if (!Number.isFinite(hold) || hold < 2 || hold > 60) throw new Error('Invalid hold duration');
const bot = mineflayer.createBot({
    host: 'world', port: 25565, username: 'ResidentTester', auth: 'offline', version: '26.3',
    checkTimeoutInterval: 20000,
});
let sent = false;
const deadline = setTimeout(() => {
    console.error('Peer integration deadline exceeded');
    bot.quit();
    process.exitCode = 1;
}, 30000 + hold * 1000);
bot.once('spawn', () => {
    console.log(JSON.stringify({ event: 'peer_spawn', players: Object.keys(bot.players) }));
    setTimeout(() => {
        if (!bot.players[target]) {
            console.error('Resident target is not online'); bot.quit(); process.exitCode = 1; return;
        }
        bot.whisper(target, message);
        sent = true;
        console.log(JSON.stringify({ event: 'request_sent', to: target, text: message }));
        setTimeout(() => bot.quit('Integration peer leaving; resident should keep working'), hold * 1000);
    }, 1500);
});
bot.on('whisper', (from, text) => console.log(JSON.stringify({ event: 'reply', from, text })));
bot.on('error', error => {
    console.error(JSON.stringify({ event: 'peer_error', code: error.code, message: error.message }));
    process.exitCode = 1;
    bot.quit();
});
bot.on('kicked', reason => {
    console.error(JSON.stringify({ event: 'peer_kicked', reason }));
    process.exitCode = 1;
});
bot.once('end', () => {
    clearTimeout(deadline);
    console.log(JSON.stringify({ event: 'peer_disconnected', requestSent: sent }));
    if (!sent) process.exitCode = 1;
});
