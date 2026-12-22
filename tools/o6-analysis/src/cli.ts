// Usage: node tools/o6-analysis/src/cli.ts <runDir> [--out <dir>] [--start <ms|ISO>] [--end <ms|ISO>] [--strict]
import { main } from './main.ts';

process.exitCode = main(process.argv.slice(2));
