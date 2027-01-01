import fs from 'fs';
import path from 'path';

const MIGRATION_PATH = path.resolve(
  __dirname,
  '../../../../prisma/migrations/20261231_add_face_avatar_models/migration.sql'
);

describe('Prisma migration 20261231_add_face_avatar_models', () => {
  it('exists without UTF-8 BOM and sets a bounded lock_timeout', () => {
    expect(fs.existsSync(MIGRATION_PATH)).toBe(true);
    const raw = fs.readFileSync(MIGRATION_PATH);
    // Must not start with UTF-8 BOM (EF BB BF)
    expect(
      raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
    ).toBe(false);

    const sql = raw.toString('utf8');
    expect(sql).toMatch(/SET\s+LOCAL\s+lock_timeout\s*=\s*'5s';/i);
  });

  it('creates all 3 face-avatar tables idempotently with CREATE TABLE IF NOT EXISTS', () => {
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');

    expect(sql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+"FaceAvatar"\s*\(/
    );
    expect(sql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+"FaceAvatarPhoto"\s*\(/
    );
    expect(sql).toMatch(
      /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+"FaceExpressionJob"\s*\(/
    );
  });

  it('creates all 6 schema indexes idempotently with IF NOT EXISTS', () => {
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');

    const expectedIndexes = [
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+"FaceAvatar_userId_isDefault_idx"\s+ON\s+"FaceAvatar"\("userId",\s*"isDefault"\);/,
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+"FaceAvatarPhoto_avatarId_expression_idx"\s+ON\s+"FaceAvatarPhoto"\("avatarId",\s*"expression"\);/,
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+"FaceExpressionJob_avatarId_idx"\s+ON\s+"FaceExpressionJob"\("avatarId"\);/,
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+"FaceExpressionJob_userId_status_idx"\s+ON\s+"FaceExpressionJob"\("userId",\s*"status"\);/,
      /CREATE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+"FaceExpressionJob_userId_createdAt_idx"\s+ON\s+"FaceExpressionJob"\("userId",\s*"createdAt"\s+DESC\);/,
      /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+"FaceExpressionJob_userId_idempotencyKey_key"\s+ON\s+"FaceExpressionJob"\("userId",\s*"idempotencyKey"\);/,
    ];

    for (const pattern of expectedIndexes) {
      expect(sql).toMatch(pattern);
    }
  });

  it('wraps all 4 foreign key constraints in duplicate_object exception guards', () => {
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');

    const expectedForeignKeys = [
      {
        table: 'FaceAvatar',
        constraint: 'FaceAvatar_userId_fkey',
        column: 'userId',
        refTable: 'User',
      },
      {
        table: 'FaceAvatarPhoto',
        constraint: 'FaceAvatarPhoto_avatarId_fkey',
        column: 'avatarId',
        refTable: 'FaceAvatar',
      },
      {
        table: 'FaceExpressionJob',
        constraint: 'FaceExpressionJob_avatarId_fkey',
        column: 'avatarId',
        refTable: 'FaceAvatar',
      },
      {
        table: 'FaceExpressionJob',
        constraint: 'FaceExpressionJob_userId_fkey',
        column: 'userId',
        refTable: 'User',
      },
    ];

    for (const fk of expectedForeignKeys) {
      const guardedBlockRe = new RegExp(
        `DO\\s+\\$\\$\\s+BEGIN[\\s\\S]*?ALTER\\s+TABLE\\s+"${fk.table}"\\s+ADD\\s+CONSTRAINT\\s+"${fk.constraint}"\\s+FOREIGN\\s+KEY\\s*\\("${fk.column}"\\)\\s+REFERENCES\\s+"${fk.refTable}"\\("id"\\)\\s+ON\\s+DELETE\\s+CASCADE\\s+ON\\s+UPDATE\\s+CASCADE;[\\s\\S]*?EXCEPTION\\s+WHEN\\s+duplicate_object\\s+THEN\\s+NULL;[\\s\\S]*?END\\s+\\$\\$;`,
        'i'
      );
      expect(sql).toMatch(guardedBlockRe);
    }
  });
});
