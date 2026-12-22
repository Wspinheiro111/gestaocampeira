import type { Client, InArgs, InStatement, Replicated, ResultSet, Transaction, TransactionMode } from "@libsql/client";

// O cliente LibSQL local abre outra conexão depois de cada transação. PRAGMAs são por conexão.
// A fila por arquivo também evita que BEGIN IMMEDIATE bloqueie o event loop enquanto outro
// cliente deste processo mantém a transação aberta. Não substitui o bloqueio entre processos.
class FilaArquivo {
  private fila: Promise<void> = Promise.resolve();
  referencias = 0;
  pendentes = 0;
  constructor(readonly caminho: string) {}
  async adquirir(): Promise<() => void> {
    const anterior = this.fila;
    let liberar: (() => void) | undefined;
    this.fila = new Promise<void>((resolve) => { liberar = resolve; });
    if (!liberar) throw new Error("Não foi possível preparar a fila do banco local.");
    const concluir = liberar;
    this.pendentes++;
    await anterior;
    let liberada = false;
    return () => {
      if (!liberada) { liberada = true; this.pendentes--; concluir(); limparFila(this); }
    };
  }
}
const filas = new Map<string, FilaArquivo>();
function limparFila(fila: FilaArquivo): void {
  if (fila.referencias === 0 && fila.pendentes === 0 && filas.get(fila.caminho) === fila) filas.delete(fila.caminho);
}
function obterFila(caminho: string): FilaArquivo {
  let fila = filas.get(caminho);
  if (!fila) { fila = new FilaArquivo(caminho); filas.set(caminho, fila); }
  fila.referencias++;
  return fila;
}
/** Outra conexão segura o banco. Nada foi gravado e a operação pode ser repetida. */
export function bancoOcupado(erro: unknown): boolean {
  let atual: unknown = erro;
  for (let i = 0; i < 6 && typeof atual === "object" && atual !== null; i++) {
    if ("code" in atual && typeof atual.code === "string" && /^SQLITE_(BUSY|LOCKED)/u.test(atual.code)) return true;
    atual = "cause" in atual ? atual.cause : null;
  }
  return false;
}
export class ClienteLocal implements Client {
  private fila: FilaArquivo;
  private configurada = false;
  // O SQLite deixa em andamento a instrução recusada por banco ocupado. Enquanto o coletor de lixo não a descarta, todo COMMIT
  // seguinte nessa conexão falha, mesmo com o banco já livre. Por isso ela é trocada antes do próximo uso.
  private presa = false;
  private encerrada = false;
  constructor(private readonly original: Client, caminho: string) { this.fila = obterFila(caminho); }

  async inicializar(): Promise<void> {
    const liberar = await this.fila.adquirir();
    try {
      await this.original.execute("PRAGMA busy_timeout = 5000");
      const wal = await this.original.execute("PRAGMA journal_mode = WAL");
      if (String(wal.rows[0]?.[0]).toLowerCase() !== "wal") throw new Error("Não foi possível ativar o WAL.");
      await this.preparar(true);
    } finally { liberar(); }
  }
  private readonly conferirErro = (erro: unknown): void => { this.configurada = false; if (bancoOcupado(erro)) this.presa = true; };
  private async preparar(forcar = false): Promise<void> {
    if (this.presa && !this.encerrada) {
      // Quem chama já segura a fila do arquivo, então nenhuma transação deste cliente usa a conexão antiga.
      await this.original.reconnect();
      this.presa = false;
      this.configurada = false;
    }
    if (this.configurada && !forcar) return;
    this.configurada = false;
    for (const comando of ["PRAGMA query_only = OFF", "PRAGMA foreign_keys = ON", "PRAGMA synchronous = FULL", "PRAGMA busy_timeout = 5000", "PRAGMA recursive_triggers = ON"]) await this.original.execute(comando);
    for (const [nome, esperado] of [["query_only", 0], ["foreign_keys", 1], ["synchronous", 2], ["busy_timeout", 5000], ["recursive_triggers", 1]] as const) {
      const resultado = await this.original.execute(`PRAGMA ${nome}`);
      if (Number(resultado.rows[0]?.[0]) !== esperado) throw new Error(`PRAGMA ${nome} não aplicado na conexão local.`);
    }
    const wal = await this.original.execute("PRAGMA journal_mode");
    if (String(wal.rows[0]?.[0]).toLowerCase() !== "wal") throw new Error("A conexão local não está em modo WAL.");
    this.configurada = true;
  }
  private async executar<T>(acao: () => Promise<T>): Promise<T> {
    const liberar = await this.fila.adquirir();
    try { await this.preparar(); return await acao(); }
    catch (erro) { if (bancoOcupado(erro)) this.conferirErro(erro); throw erro; }
    finally { liberar(); }
  }
  execute(stmt: InStatement): Promise<ResultSet>;
  execute(sql: string, args?: InArgs): Promise<ResultSet>;
  execute(stmt: InStatement, args?: InArgs): Promise<ResultSet> {
    return this.executar(() => typeof stmt === "string" ? this.original.execute(stmt, args) : this.original.execute(stmt));
  }
  batch(stmts: Array<InStatement | [string, InArgs?]>, mode?: TransactionMode): Promise<ResultSet[]> {
    return this.executar(async () => {
      if (mode !== "read") return this.original.batch(stmts, mode);
      try {
        await this.original.execute("PRAGMA query_only = ON");
        const leitura = await this.original.execute("PRAGMA query_only");
        if (Number(leitura.rows[0]?.[0]) !== 1) throw new Error("O lote local não está protegido contra escrita.");
        return await this.original.batch(stmts, mode);
      } finally {
        // A próxima operação reaplica e confere query_only=OFF, inclusive após erro.
        this.configurada = false;
      }
    });
  }
  migrate(stmts: Array<InStatement>): Promise<ResultSet[]> { return this.executar(() => this.original.migrate(stmts)); }
  executeMultiple(sql: string): Promise<void> { return this.executar(() => this.original.executeMultiple(sql)); }
  sync(): Promise<Replicated> { return this.executar(() => this.original.sync()); }
  async transaction(mode?: TransactionMode): Promise<Transaction> {
    const liberar = await this.fila.adquirir();
    try {
      await this.preparar(true);
      if (mode === "read") {
        await this.original.execute("PRAGMA query_only = ON");
        const leitura = await this.original.execute("PRAGMA query_only");
        if (Number(leitura.rows[0]?.[0]) !== 1) throw new Error("A transação local não está protegida contra escrita.");
      }
      const transacao = await this.original.transaction(mode);
      this.configurada = false;
      return new TransacaoLocal(transacao, liberar, this.conferirErro);
    } catch (erro) { this.conferirErro(erro); liberar(); throw erro; }
  }
  close(): void {
    if (this.encerrada) return;
    this.encerrada = true;
    try { this.original.close(); } finally { this.fila.referencias--; limparFila(this.fila); }
  }
  async reconnect(): Promise<void> {
    if (this.encerrada) { this.fila = obterFila(this.fila.caminho); this.encerrada = false; }
    const liberar = await this.fila.adquirir();
    try {
      if (this.encerrada) throw new Error("A conexão local foi encerrada durante a reconexão.");
      await this.original.reconnect();
      this.configurada = false;
      await this.preparar(true);
    } catch (erro) { this.close(); throw erro; }
    finally { liberar(); }
  }
  get closed(): boolean { return this.original.closed; }
  get protocol(): string { return this.original.protocol; }
}

class TransacaoLocal implements Transaction {
  constructor(private readonly original: Transaction, private readonly liberar: () => void, private readonly conferirErro: (erro: unknown) => void) {}
  private async observar<T>(acao: () => Promise<T>): Promise<T> {
    try { return await acao(); }
    catch (erro) { this.conferirErro(erro); throw erro; }
  }
  execute(stmt: InStatement): Promise<ResultSet> { return this.observar(() => this.original.execute(stmt)); }
  batch(stmts: InStatement[]): Promise<ResultSet[]> { return this.observar(() => this.original.batch(stmts)); }
  executeMultiple(sql: string): Promise<void> { return this.observar(() => this.original.executeMultiple(sql)); }
  async commit(): Promise<void> {
    try { await this.observar(() => this.original.commit()); }
    finally { if (this.original.closed) this.liberar(); }
  }
  async rollback(): Promise<void> {
    try { await this.observar(() => this.original.rollback()); }
    finally { try { if (!this.original.closed) this.original.close(); } finally { this.liberar(); } }
  }
  close(): void { try { this.original.close(); } finally { this.liberar(); } }
  get closed(): boolean { return this.original.closed; }
}
