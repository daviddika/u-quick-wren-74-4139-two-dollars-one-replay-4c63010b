// Ramp-rider entrypoint: speaks agent-fun/replay/v2 on stdin/stdout.
// The strategy lives in strategy.ts; this file only wires it to the wire.
import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
