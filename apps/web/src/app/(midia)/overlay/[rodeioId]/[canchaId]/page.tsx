import { lerEndereco } from "../../../endereco";
import type { PropsMidia } from "../../../endereco";
import { Overlay } from "./overlay";

export default async function PaginaOverlay(props: PropsMidia) {
  const { endereco, consulta } = await lerEndereco(props);
  return endereco ? <Overlay {...endereco} verde={consulta.chroma === "green"} ensaio={consulta.ensaio === "1"} />
    : <main className="faixa faixa-ensaio"><p className="faixa-recado">Endereço incompleto. Copie o link da transmissão novamente no painel da patronagem.</p></main>;
}
