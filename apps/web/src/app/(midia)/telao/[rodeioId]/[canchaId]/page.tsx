import { lerEndereco } from "../../../endereco";
import type { PropsMidia } from "../../../endereco";
import { Telao } from "./telao";

export default async function PaginaTelao(props: PropsMidia) {
  const { endereco } = await lerEndereco(props);
  return endereco ? <Telao {...endereco} /> : <main className="telao telao-recado"><h1>Endereço incompleto</h1><p>Copie o link do telão novamente no painel da patronagem.</p></main>;
}
