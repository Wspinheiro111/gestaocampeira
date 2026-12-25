import { createServer } from "node:http";

// O outro lado da ligação: um servidor HTTP local que segue o protocolo de consulta do GestãoCTG, só com pessoas inventadas.
const SEGREDO = "senha-da-ligacao-exclusiva-do-teste-e2e";
/** CPF com dígitos verificadores certos, para número que não é de ninguém do cadastro de demonstração. */
const cpf = base => { const digitos = [...String(base).padStart(9, "0")].map(Number); for (const peso of [10, 11]) { const resto = digitos.reduce((soma, digito, i) => soma + digito * (peso - i), 0) * 10 % 11; digitos.push(resto % 10); } return digitos.join(""); };

/** CTG que ainda não existe aqui: nasce do cadastro de lá, com dois patrões para escolher. */
export const NOVO = { nome: "CTG Porteira do Rincão", cnpj: "11.222.333/0001-81", cidade: "Vacaria", uf: "RS", patroes: [{ nome: "Olavo Brum Teste", email: "olavo@exemplo.com.br" }, { nome: "Rita Brum Teste", email: "rita@exemplo.com.br" }] };
/** O mesmo CTG do rodeio de demonstração, sem CNPJ do lado de lá, como acontece: só o e-mail do patrão acha. */
export const PARCEIRO = { nome: "CTG Sentinela das Missões", cnpj: null, cidade: "Santo Ângelo", uf: "RS", patroes: [{ nome: "Patrão Sentinela", email: "sentinela@exemplo.com.br" }] };
export const LACADORES = [
  { nome: "Percival Antunes Teste", cpf: cpf(700100201), data_nascimento: "1988-03-12", genero: "M" },
  { nome: "Dorvalina Prestes Teste", cpf: cpf(700100202), data_nascimento: "1995-11-30", genero: "F" },
  { nome: "Laçador Sem Documento", cpf: null, data_nascimento: null, genero: null },
];
export const NOVATO = { nome: "Valdomiro Chaves Teste", cpf: cpf(700100203), data_nascimento: "1979-06-05", genero: "M" };

/** `E2E_GESTAOCTG_URL` e `E2E_GESTAOCTG_SECRET` levam o mesmo roteiro ao GestãoCTG de verdade, em ambiente de teste e com estes mesmos cadastros. Aí ele não pode ser mandado falhar nem mudar. */
export async function ligarGestaoCtg() {
  if (process.env.E2E_GESTAOCTG_URL) return { url: process.env.E2E_GESTAOCTG_URL, segredo: process.env.E2E_GESTAOCTG_SECRET ?? "", local: null, fechar: async () => undefined };
  const local = { fora: false, lacadores: [...LACADORES] }, ctgs = [{ id: 41, ...NOVO }, { id: 42, ...PARCEIRO }];
  const servidor = createServer((pedido, resposta) => {
    const partes = [], enviar = (status, corpo) => resposta.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(corpo));
    pedido.on("data", parte => partes.push(parte)).on("end", () => {
      if (local.fora) return enviar(502, {});
      if (pedido.method !== "POST" || pedido.headers.authorization !== `Bearer ${SEGREDO}`) return enviar(401, {});
      const corpo = JSON.parse(Buffer.concat(partes).toString("utf8"));
      if (pedido.url === "/api/integracoes/campeira/ctgs") return enviar(200, { ctgs: ctgs.filter(ctg => corpo.id ? String(ctg.id) === corpo.id : corpo.cnpj ? ctg.cnpj?.replace(/\D/g, "") === corpo.cnpj : ctg.patroes.some(({ email }) => email === corpo.email)) });
      if (pedido.url === "/api/integracoes/campeira/lacadores") {
        if (corpo.ctg_id !== "42") return enviar(410, {});
        const de = Number(corpo.depois ?? 0), ate = de + 2;
        return enviar(200, { lacadores: local.lacadores.slice(de, ate).map((pessoa, i) => ({ id: de + i + 1, ...pessoa })), proximo: ate < local.lacadores.length ? String(ate) : null });
      }
      return enviar(404, {});
    });
  });
  await new Promise(pronto => servidor.listen(0, "127.0.0.1", pronto));
  return { url: `http://127.0.0.1:${servidor.address().port}`, segredo: SEGREDO, local, fechar: async () => { servidor.closeAllConnections(); await new Promise(pronto => servidor.close(pronto)); } };
}
