// Set (or change) the admin panel password. Changing it signs out every admin
// session. Usage: NODE_ENV=production npm run admin:set-password

const readline = require('readline');
const bcrypt = require('bcrypt');
const db = require('../db/connection');

function ask(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer); });
    rl._writeToOutput = () => {}; // never echo the password
  });
}

async function main() {
  if (!process.stdin.isTTY) throw new Error('Run this in a terminal (with ssh, add -t).');
  const password = await ask('New admin password (12+ characters, not shown as you type): ');
  if (password.length < 12 || Buffer.byteLength(password) > 72) throw new Error('Use 12 to 72 characters. Nothing was changed.');
  if ((await ask('Type it again: ')) !== password) throw new Error('The passwords do not match. Nothing was changed.');
  await db.query(
    `INSERT INTO admin_credentials (id, password_hash) VALUES (1, $1)
     ON CONFLICT (id) DO UPDATE SET password_hash = EXCLUDED.password_hash, updated_at = now()`,
    [await bcrypt.hash(password, 12)]
  );
  console.log('Admin password saved.');
}

main()
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => db.end());
