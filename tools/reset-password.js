/* 手工重置密码（管理员本地运行，服务端不提供此接口）
   用法：node tools/reset-password.js <用户名> <新密码>
   直接改 data/comic.db 的 pass_hash / salt，并让该用户所有会话失效。
   改完请手工发邮件告知用户，并把对应的 reset_requests 记录标记 done=1。 */
const { DatabaseSync } = require('node:sqlite');
const crypto = require('crypto');
const path = require('path');

const [username, password] = process.argv.slice(2);
if (!username || !password || password.length < 6) {
  console.error('用法：node tools/reset-password.js <用户名> <新密码（至少6位）>');
  process.exit(1);
}

const db = new DatabaseSync(path.join(__dirname, '..', 'data', 'comic.db'));
const user = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
if (!user) {
  console.error('用户不存在：' + username);
  db.close();
  process.exit(1);
}

const salt = crypto.randomBytes(16).toString('hex');
const hash = crypto.scryptSync(password, salt, 64).toString('hex');
db.prepare('UPDATE users SET pass_hash = ?, salt = ? WHERE id = ?').run(hash, salt, user.id);
db.prepare('DELETE FROM sessions WHERE owner = ?').run(user.id);
db.close();
console.log(`已重置 ${username} 的密码，并使其所有会话失效。请手工发邮件告知用户。`);
