import { execFileSync } from 'node:child_process';

const files = [
  'index.js', 'auth.js', 'database.js', 'database-postgres.js',
  'database-provider.js', 'faceRecognice.js', 'src/http-errors.js', 'src/validators.js',
  'attendanceDecision.js', 'src/attendance-rule.js', 'src/admin-password.js', 'src/postgres-migrations.js', 'src/sqlite-migrations.js', 'src/data-integrity.js', 'src/audit-pagination.js', 'src/report-period.js', 'src/report-store.js', 'src/report-export.js', 'src/image-policy.js', 'src/request-security.js', 'src/kiosk-store.js', 'cleanTempImg.js'
];

for (const file of files) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'inherit' });
}

console.log(`Syntax OK: ${files.length} backend files`);
