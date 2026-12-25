import { createECDH, createHmac, createPrivateKey } from "node:crypto";
import { ALFABETO_CODIGO, uuidV7Schema } from "@gestao-campeira/contracts";
import { conferirToken } from "../sync/snapshot.js";

/*
 * Tudo o que um computador do parque precisa para se identificar sai de um segredo só, que fica na nuvem. Nada disso é gravado:
 * a nuvem refaz a conta quando precisa, inclusive para conferir as provas que o computador assina com a própria senha.
 */
export type SegredosParque = ReturnType<typeof criarSegredos>;
const PREFIXO = "gch1";

export function criarSegredos(segredo: string) {
  const assinar = (uso: string, ...partes: string[]) => createHmac("sha256", segredo).update(JSON.stringify([`campeira-parque-${uso}-v1`, ...partes])).digest();
  const token = (tenantId: string, deviceId: string) => `${PREFIXO}.${deviceId}.${assinar("token", tenantId, deviceId).toString("hex")}`;
  return {
    token,
    /**
     * Assina as sessões dentro do parque. É igual entre os computadores do CTG, para o reserva assumir o rodeio sem ninguém entrar de novo,
     * e muda para os próximos sempre que a direção retira um: quem levou o antigo não abre sessão no novo.
     */
    sessao: (tenantId: string, retirados: number) => assinar("sessao", tenantId, String(retirados)).toString("hex"),
    /**
     * Chave da autoridade que assina os certificados do parque. Sai igual para todos os computadores do CTG, e por isso o reserva atende no lugar
     * do antigo sem ninguém mexer nos aparelhos. Muda junto com a das sessões: quem levou um computador retirado não se passa pelos próximos.
     */
    autoridade(tenantId: string, retirados: number): string {
      const curva = createECDH("prime256v1");
      for (let tentativa = 0; ; tentativa += 1) {
        const d = assinar("autoridade", tenantId, String(retirados), String(tentativa));
        // Um número fora da curva é recusado aqui. A chance é de uma em quatro bilhões, e a próxima tentativa sai igual em todo lugar.
        try { curva.setPrivateKey(d); } catch { continue; }
        const ponto = curva.getPublicKey(), parte = (inicio: number) => ponto.subarray(inicio, inicio + 32).toString("base64url");
        return createPrivateKey({ format: "jwk", key: { kty: "EC", crv: "P-256", d: d.toString("base64url"), x: parte(1), y: parte(33) } }).export({ type: "pkcs8", format: "pem" }).toString();
      }
    },
    /** Doze caracteres de 32 possibilidades: 60 bits, para digitar uma vez, dentro do prazo e com tentativas limitadas. */
    codigo: (id: string) => Array.from(assinar("codigo", id).subarray(0, 12), (byte) => ALFABETO_CODIGO.charAt(byte % 32)).join(""),
    /** O que fica no banco para achar o pedido. Quem lê o banco não consegue voltar daqui para o código. */
    impressao: (codigo: string) => assinar("impressao", codigo).toString("hex"),
    /** Identificação que a senha declara. Sozinha não prova nada: `confere` precisa saber de que CTG é o computador. */
    declarado(autorizacao: string | undefined): string | null {
      const partes = (autorizacao?.startsWith("Bearer ") ? autorizacao.slice(7) : "").split("."), deviceId = uuidV7Schema.safeParse(partes[1]);
      return partes.length === 3 && partes[0] === PREFIXO && deviceId.success ? deviceId.data : null;
    },
    confere: (autorizacao: string | undefined, tenantId: string, deviceId: string) => conferirToken(autorizacao, token(tenantId, deviceId)),
  };
}

export const escreverCodigo = (codigo: string) => `${codigo.slice(0, 4)}-${codigo.slice(4, 8)}-${codigo.slice(8)}`;
