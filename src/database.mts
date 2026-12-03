import duckdb from '@duckdb/node-api';
import crypto from 'node:crypto';
import { ModelPullReportOutputFieldInfo } from './models.mjs';
import { reportColumnMetadata } from './tally.mjs';
import { parseIntEnv } from './utility.mjs';

const instance = await duckdb.DuckDBInstance.create(':memory:');
const conn = await instance.connect();

// Disable external file access to prevent DuckDB file-system escape attacks
await conn.run("SET enable_external_access = false;");

// SQL safety: only allow SELECT statements, block dangerous keywords and file-access functions
const SQL_BLOCKED_PATTERN = /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|REPLACE|MERGE|COPY|ATTACH|DETACH|INSTALL|LOAD|EXPORT|IMPORT|CALL|EXECUTE|EXEC|PRAGMA|SET|GRANT|REVOKE)\b/i;
const SQL_BLOCKED_FUNCTIONS = /\b(read_csv_auto|read_csv|read_parquet|read_json|read_json_auto|read_text|read_blob|write_csv|write_parquet|httpfs|http_get|http_post|glob|system|getenv)\b/i;

export function validateSQL(sql: string): string | null {
    const trimmed = sql.trim().replace(/;+$/, '').trim();
    if (!trimmed) return 'Empty SQL query';
    
    // Must start with SELECT or WITH (for CTEs)
    if (!/^\s*(SELECT|WITH)\b/i.test(trimmed)) {
        return 'Only SELECT queries are allowed';
    }
    
    // Block dangerous statements that could be embedded (e.g., in subqueries or unions)
    if (SQL_BLOCKED_PATTERN.test(trimmed)) {
        const match = trimmed.match(SQL_BLOCKED_PATTERN);
        return `Blocked SQL keyword: ${match?.[0]?.toUpperCase()}`;
    }
    
    // Block file-access and system functions
    if (SQL_BLOCKED_FUNCTIONS.test(trimmed)) {
        const match = trimmed.match(SQL_BLOCKED_FUNCTIONS);
        return `Blocked function: ${match?.[0]}`;
    }
    
    return null; // valid
}

const generateRandomString = (): string => {
    return 't_' + crypto.randomUUID().replace(/-/g, '');
};

/**
 * The day number DuckDB stores for a date: days since 1970-01-01, counted from the date's LOCAL
 * calendar day. Tally's dates are parsed as local midnight, and local midnight is still the
 * previous day in UTC anywhere ahead of UTC. Dividing getTime() by a day therefore stored every
 * date one day early in India (UTC+5:30): a voucher of 1 November read back as 31 October.
 */
export function calendarDaysSinceEpoch(value: Date): number {
    return Math.round(Date.UTC(value.getFullYear(), value.getMonth(), value.getDate()) / (1000 * 60 * 60 * 24));
}

export function cacheTable(reportName: string, data: any[]): Promise<string> {

    return new Promise<string>(async (resolve, reject) => {
        try {
            // no table to be created if no data is found
            if (!data || data.length === 0)
                return resolve('');

            const columns: ModelPullReportOutputFieldInfo[] = reportColumnMetadata(reportName) || [];

            // generate a random table name
            const tableId = generateRandomString();

            let sqlCreateTable = `CREATE OR REPLACE TABLE ${tableId} (`;

            // iterate through each column to create table schema columns
            for (const col of columns) {
                let sqlDataType = '';
                if (col.datatype === 'number')
                    sqlDataType = 'DECIMAL(18,4)';
                else if (col.datatype === 'boolean')
                    sqlDataType = 'BOOLEAN';
                else if (col.datatype === 'date')
                    sqlDataType = 'DATE';
                else
                    sqlDataType = 'TEXT';

                sqlCreateTable += `${col.name} ${sqlDataType}, `;
            }


            sqlCreateTable = sqlCreateTable.slice(0, -2); // remove trailing comma
            sqlCreateTable += `);`;
            await conn.run(sqlCreateTable);

            // iterate through each row to insert data
            const dbAppender = await conn.createAppender(tableId);

            for (const row of data) {
                for (const col of columns) {
                    let value = row[col.name];
                    if (col.datatype === 'number') {
                        if (!isNaN(value)) {
                            const n = BigInt(Math.round(value * 10000)); // 4 decimal places
                            const _value = new duckdb.DuckDBDecimalValue(n, 18, 4);
                            dbAppender.appendDecimal(_value);
                        }
                        else {
                            dbAppender.appendNull();
                        }
                    }
                    else if (col.datatype === 'boolean' && typeof value === 'boolean') {
                        dbAppender.appendBoolean(value);
                    }
                    else if (col.datatype === 'date') {
                        if (typeof value === 'object' && value instanceof Date) {
                            const daysSinceEpoch = calendarDaysSinceEpoch(value);
                            const _value = new duckdb.DuckDBDateValue(daysSinceEpoch);
                            dbAppender.appendDate(_value);
                        }
                        else {
                            dbAppender.appendNull();
                        }
                    }
                    else {
                        dbAppender.appendVarchar(value || '');
                    }
                }
                dbAppender.endRow(); // append the row
            }
            dbAppender.closeSync(); // commit output into the table

            // set timeout to drop the table after configured retention period
            const tableRetentionMs = parseIntEnv(process.env.DB_TABLE_RETENTION_MS, 900000); // default 15 min
            setTimeout(async () => await conn.run(`DROP TABLE IF EXISTS ${tableId};`), tableRetentionMs);

            resolve(tableId);
        } catch (err) {
            reject(err);
            console.error(JSON.stringify(err));
        }
    });
}

export async function executeSQL(sql: string): Promise<string> {
    return new Promise<string>(async (resolve, reject) => {
        try {
            const result = await conn.runAndReadAll(sql);
            const lstHeader = result.columnNames();
            const lstDataType = result.columnTypes()
            const lstData = result.getRows();

            // write header with tab separated values
            let retval = lstHeader.join('\t') + '\n';

            // iterate through each row and append tab separated values
            for (let r = 0; r < lstData.length; r++) {
                let lstRowValue: string[] = [];
                for (let c = 0; c < lstHeader.length; c++) {
                    let dataType = lstDataType[c];
                    let cellValue = lstData[r][c]?.valueOf();
                    let cellText  = lstData[r][c]?.toString() || '';
                    if (dataType.typeId === duckdb.DuckDBTypeId.DATE) {
                        // convert date to YYYY-MM-DD format
                        if (cellValue && typeof cellValue === 'object' && cellValue instanceof Date)
                            cellText = cellValue.toISOString().substring(0,10);
                    }
                    else if (dataType.typeId === duckdb.DuckDBTypeId.DECIMAL) {
                        // convert decimal to number to get rid of extra 0
                        if (cellValue && cellValue instanceof duckdb.DuckDBDecimalValue)
                            cellText = cellValue.toDouble().valueOf().toString();
                    }
                    lstRowValue.push(cellText);
                }
                retval += lstRowValue.join('\t') + '\n';
            }
            //remove last newline
            retval = retval.slice(0, -1);

            resolve(retval);
        } catch (err) {
            reject(err);
            console.error(JSON.stringify(err));
        }
    });
}