"use client";

import { origemDaNuvem } from "../../../lib/api";
import { Qr } from "../../qr";

/**
 * O endereço do parque é um número da rede local, e nenhuma autoridade da internet garante um número desses: quem garante é o próprio CTG, com uma
 * autoridade só dele, igual em todos os computadores. Por isso o reserva entra no lugar do principal sem ninguém voltar aos aparelhos.
 * O certificado sai daqui, da nuvem, por HTTPS: assim ninguém na rede do parque consegue entregar outro no lugar.
 */
export function Certificado({ device_id, nome, numero }: { device_id: string; nome: string; numero: string }) {
  const url = `${origemDaNuvem()}/api/v1/parque/${device_id}/certificado`;
  return <div className="certificado"><p>Cada tablet, notebook ou celular que abrir as telas do parque precisa confiar neste certificado uma vez. Faça antes do dia, com internet.</p>
    <p>No aparelho ele aparece como <strong>Gestao Campeira - Parque {numero}</strong> e vale para todos os computadores com esse número, inclusive o reserva.</p>
    <Qr conteudo={url} rotulo={`QR Code do certificado de ${nome}`} />
    <p><a href={url}>Baixar o certificado neste aparelho</a></p>
    <details><summary>Tablet ou celular Android</summary><ol className="numerada"><li>Aponte a câmera para o código e baixe o arquivo.</li><li>Abra Configurações e procure por <strong>certificado</strong>. Escolha instalar um certificado de CA.</li><li>O Android avisa que a rede pode ser monitorada. Confirme e escolha o arquivo baixado.</li><li>Feche o Chrome e abra de novo.</li></ol></details>
    <details><summary>iPad ou iPhone</summary><ol className="numerada"><li>Aponte a câmera para o código, abra no Safari e permita baixar o perfil.</li><li>Em Ajustes, toque em <strong>Perfil Baixado</strong> e instale.</li><li>Em Ajustes, Geral, Sobre, Ajustes de Confiança de Certificados, ligue a chave do <strong>Gestao Campeira</strong>. Sem este passo o aparelho não confia.</li></ol></details>
    <details><summary>Computador com Windows</summary><ol className="numerada"><li>Baixe o arquivo e abra com dois cliques.</li><li>Clique em Instalar Certificado e escolha <strong>Autoridades de Certificação Raiz Confiáveis</strong>.</li><li>Feche o navegador e abra de novo. O Firefox pede o certificado dentro dele, em Configurações, Privacidade e Segurança.</li></ol></details></div>;
}
