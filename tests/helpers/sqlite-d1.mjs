// 基于 sql.js（纯 WASM SQLite）的 D1 兼容层，供测试在 Node 18/20/22 上运行真实 SQL。
//
// 与 Cloudflare D1 的差异：
// - D1 不接受 boolean / undefined 参数，这里对 boolean 直接抛错（与 D1 一致），undefined 转成 null
// - last_row_id 通过 last_insert_rowid() 取得
// 与 Cloudflare D1 一致的限制：
// - 每条查询最多 100 个绑定参数（sql.js 本身允许 32766 个，不加限制的话测试发现不了超限）
import { createRequire } from 'node:module';
import initSqlJs from 'sql.js';

const require = createRequire(import.meta.url);
let SQL = null;

// https://developers.cloudflare.com/d1/platform/limits/
const MAX_BOUND_PARAMS = 100;

async function getSql() {
    if (!SQL) {
        SQL = await initSqlJs({ locateFile: (file) => require.resolve(`sql.js/dist/${file}`) });
    }
    return SQL;
}

function normalizeParams(params) {
    return params.map((value) => {
        if (value === undefined) return null;
        if (typeof value === 'boolean') throw new Error("Type 'boolean' not supported for value");
        return value;
    });
}

export async function createSqliteD1() {
    const SQLLib = await getSql();
    const database = new SQLLib.Database();

    const prepare = (sqlText) => {
        let stmt = null;
        const ensure = () => {
            if (!stmt) stmt = database.prepare(sqlText);
            return stmt;
        };
        const make = (params) => {
            if (params.length > MAX_BOUND_PARAMS) {
                throw new Error(`D1: too many bound parameters (${params.length} > ${MAX_BOUND_PARAMS})`);
            }
            const run = (fn) => {
                const s = ensure();
                s.reset();
                s.bind(normalizeParams(params));
                try {
                    return fn(s);
                } finally {
                    s.reset();
                }
            };

            return {
                async first() {
                    return run((s) => (s.step() ? s.getAsObject() : null));
                },
                async all() {
                    return run((s) => {
                        const results = [];
                        while (s.step()) results.push(s.getAsObject());
                        return { success: true, results, meta: {} };
                    });
                },
                async run() {
                    run((s) => { s.step(); });
                    const changes = database.getRowsModified();
                    let lastRowId = 0;
                    if (changes > 0) {
                        const result = database.exec('SELECT last_insert_rowid()');
                        lastRowId = result[0]?.values?.[0]?.[0] ?? 0;
                    }
                    return { success: true, meta: { changes, last_row_id: lastRowId, duration: 0, size: 0, changed_db: changes > 0 } };
                }
            };
        };

        const statement = make([]);
        statement.bind = (...params) => make(params);
        return statement;
    };

    return {
        prepare,
        async batch(statements) {
            const results = [];
            database.run('BEGIN TRANSACTION');
            try {
                for (const statement of statements) results.push(await statement.run());
                database.run('COMMIT');
                return results;
            } catch (error) {
                try { database.run('ROLLBACK'); } catch (rollbackError) { /* preserve the original SQL error */ }
                throw error;
            }
        },
        // ---- 以下为测试辅助方法 ----
        exec(sqlText) {
            database.run(sqlText);
        },
        query(sqlText, params = []) {
            const stmt = database.prepare(sqlText);
            try {
                stmt.bind(normalizeParams(params));
                const rows = [];
                while (stmt.step()) rows.push(stmt.getAsObject());
                return rows;
            } finally {
                stmt.free();
            }
        },
        close() {
            database.close();
        }
    };
}
