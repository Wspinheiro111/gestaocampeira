import { describe, expect, it } from "vitest";
import { ALFABETO_CODIGO, codigoDigitadoSchema, conferenciaParqueSchema, enderecoParqueSchema, ipPrivado, pacoteParqueSchema, situacaoParqueSchema } from "../src/index.js";

describe("Computador do parque", () => {
  it("só aceita endereço da rede local, com HTTPS e sem nada depois", () => {
    for (const ip of ["10.0.0.1", "10.255.255.255", "172.16.0.5", "172.31.9.9", "192.168.43.1"]) {
      expect(ipPrivado(ip), ip).toBe(true);
      expect(enderecoParqueSchema.safeParse(`https://${ip}`).success, ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.0.1", "169.254.1.1", "127.0.0.1", "100.64.0.1", "10.0.0", "10.0.0.256", "010.0.0.1", "10.0.0.1.2", "10.0.0.1 ", ""]) expect(ipPrivado(ip), ip).toBe(false);
    for (const url of ["http://10.0.0.1", "https://10.0.0.1/", "https://10.0.0.1:8443", "https://ctg.example", "https://10.0.0.1@mal.example", "https://a@10.0.0.1"]) expect(enderecoParqueSchema.safeParse(url).success, url).toBe(false);
  });

  it("lê o código como as pessoas escrevem, trocando só o que se confunde", () => {
    expect(ALFABETO_CODIGO).toHaveLength(32);
    expect(codigoDigitadoSchema.parse(" k7pm-0x1z-9QRS ")).toBe("K7PM0X1Z9QRS");
    expect(codigoDigitadoSchema.parse("K7PM OXLZ 9QRS")).toBe("K7PM0X1Z9QRS");
    expect(codigoDigitadoSchema.parse(ALFABETO_CODIGO.slice(20))).toBe(ALFABETO_CODIGO.slice(20));
    for (const codigo of ["", "K7PM-0X1Z-9QR", "K7PM-0X1Z-9QRSS", "K7PM-0X1Z-9QRU", "K7PM_0X1Z_9QRS", "K7PM0X1Z9QRÇ"]) expect(codigoDigitadoSchema.safeParse(codigo).success, codigo).toBe(false);
  });

  it("não aceita item repetido na conferência nem pacote com caminho", () => {
    const ok = { item: "REDE", situacao: "OK", detalhe: "Rede 192.168.0.10" };
    expect(conferenciaParqueSchema.safeParse([ok, { ...ok, item: "HUB" }]).success).toBe(true);
    expect(conferenciaParqueSchema.safeParse([ok, ok]).success).toBe(false);
    expect(conferenciaParqueSchema.safeParse([]).success).toBe(false);
    const pacote = { versao: "2026.12.25-abc", sistema: "linux-x64", arquivo: "campeira-2026.tar.gz", bytes: 10, sha256: "a".repeat(64) };
    expect(pacoteParqueSchema.safeParse(pacote).success).toBe(true);
    for (const errado of [{ arquivo: "../segredo" }, { arquivo: "a/b.tar.gz" }, { arquivo: ".env" }, { sha256: "A".repeat(64) }, { sistema: "win32-x64" }, { bytes: 0 }]) expect(pacoteParqueSchema.safeParse({ ...pacote, ...errado }).success, JSON.stringify(errado)).toBe(false);
    const situacao = { client_mutation_id: "018f7f11-0000-7000-8000-000000000001", maquina: "notebook", versao: "1", endereco: null, certificado_pem: null, conferencia: [ok] };
    expect(situacaoParqueSchema.safeParse(situacao).success).toBe(true);
    expect(situacaoParqueSchema.safeParse({ ...situacao, token: "x" }).success).toBe(false);
  });
});
