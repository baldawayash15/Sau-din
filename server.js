// Starts the app. This one file stays plain JavaScript, so that a computer with an old Node.js gets
// the message below instead of an error it cannot explain. Everything else is TypeScript, which Node.js runs as it is.
const [major, minor] = process.versions.node.split('.').map(Number);
// Older ones cannot run the database queries in lib/api.ts, which use numbered values such as ?1.
if (!(major === 22 && minor >= 20) && !(major === 24 && minor >= 8) && major < 25) {
  console.log(`\n  This app needs a newer Node.js. You have ${process.versions.node}.\n  Install the LTS version from https://nodejs.org and start again.\n`);
  process.exit(1);
}
// Node prints notices about its built-in database and TypeScript on every start. They are not useful here.
process.removeAllListeners('warning');
process.on('warning', w => {
  if (w.name !== 'ExperimentalWarning') console.warn(w);
});
import('./server.ts');
