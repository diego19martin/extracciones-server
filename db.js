import { createPool } from "mysql2/promise";
import env from "dotenv";

env.config({ path: './env/.env' });

// Pool real de mysql2. No se exporta: todo el código usa `pool.query` del
// envoltorio de abajo, que valida la conexión antes de usarla.
const rawPool = createPool({
    host: process.env.DB_HOST,
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_DATABASE,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    connectTimeout: 10000,
    // Mantiene vivo el socket TCP para que el firewall/NAT no lo corte en silencio.
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
});

// Errores de red o de conexión caída: la conexión ya no sirve.
const CODIGOS_DE_CONEXION = new Set([
    'ETIMEDOUT',
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'ENOTFOUND',
    'EAI_AGAIN',
    'PROTOCOL_CONNECTION_LOST',
    'PROTOCOL_SEQUENCE_TIMEOUT',
]);

export const esErrorDeConexion = (err) =>
    CODIGOS_DE_CONEXION.has(err?.code) || err?.fatal === true;

const INTENTOS = 3;
const PING_TIMEOUT_MS = 5000;
const MENSAJE_SIN_CONEXION =
    'No hay conexión con la base de datos. Reintentá en unos minutos.';

const esperar = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const conLimiteDeTiempo = (promesa, ms) => {
    let timer;
    const limite = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error(`Sin respuesta de la base en ${ms} ms`);
            err.code = 'ETIMEDOUT';
            reject(err);
        }, ms);
    });
    return Promise.race([promesa, limite]).finally(() => clearTimeout(timer));
};

// Pide una conexión al pool y la prueba con un ping. Si está muerta la descarta
// (destroy la saca del pool) y prueba con otra. Antes, una conexión muerta
// quedaba en el pool y todas las consultas fallaban con ETIMEDOUT hasta
// reiniciar el dyno (incidente del 12/12/2026).
const obtenerConexionSana = async () => {
    let ultimoError;
    for (let intento = 1; intento <= INTENTOS; intento++) {
        let conn;
        try {
            conn = await rawPool.getConnection();
            await conLimiteDeTiempo(conn.ping(), PING_TIMEOUT_MS);
            return conn;
        } catch (err) {
            ultimoError = err;
            if (conn) conn.destroy();
            if (!esErrorDeConexion(err)) throw err;
            console.warn(`[db] Conexión descartada (intento ${intento}/${INTENTOS}): ${err.code} ${err.message}`);
            // El primer reintento es inmediato (lo normal es que solo esa
            // conexión estuviera muerta); los siguientes esperan un poco.
            if (intento < INTENTOS) await esperar(500 * (intento - 1));
        }
    }
    console.error(`[db] No se pudo conectar a la base tras ${INTENTOS} intentos: ${ultimoError?.code}`);
    ultimoError.message = `${MENSAJE_SIN_CONEXION} (${ultimoError.code || 'sin código'})`;
    throw ultimoError;
};

// Misma interfaz que `pool.query` de mysql2/promise: devuelve [rows, fields].
// Solo se reintenta la obtención de la conexión, nunca la consulta en sí,
// para no duplicar un INSERT que quizás ya se ejecutó.
export const pool = {
    async query(...args) {
        const conn = await obtenerConexionSana();
        try {
            const resultado = await conn.query(...args);
            conn.release();
            return resultado;
        } catch (err) {
            if (esErrorDeConexion(err)) {
                conn.destroy();
                err.message = `${MENSAJE_SIN_CONEXION} (${err.code || 'sin código'})`;
            } else {
                conn.release();
            }
            throw err;
        }
    },
};

// Chequeo al arrancar: deja en el log si la base responde, sin datos sensibles.
pool.query('SELECT 1')
    .then(() => console.log(`[db] Conectado a ${process.env.DB_HOST}`))
    .catch((err) => console.error(`[db] Sin conexión al arrancar: ${err.code} ${err.message}`));
