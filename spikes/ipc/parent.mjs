// Stand-in for the UI extension host: spawns the gateway child and idles.
import { spawn } from 'node:child_process';
const [, , bin, stateDir, name] = process.argv;
const child = spawn(bin, [stateDir, name], { stdio: ['pipe', 'pipe', 'inherit'] });
child.stdout.on('data', (d) => process.stdout.write(d));
setInterval(() => {}, 1000);
