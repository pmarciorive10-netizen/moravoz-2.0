import type { Metadata } from 'next';
import Link from 'next/link';
import SupportLink from '@/components/support-link';

export const metadata: Metadata = {
  title: 'Política de Privacidade — MoraVoz',
  description:
    'Como o MoraVoz trata os dados pessoais de moradores, administradores e visitantes.',
};

/**
 * Política de Privacidade (página pública), versão 2.1 de
 * 17/12/2026. O texto descreve as práticas reais da plataforma —
 * inclusive a foto do visitante desativada no momento (se for
 * ativada, retenção de 25 dias) e a retenção de 2 anos
 * dos registros de chamadas, visitas, entradas, aberturas do portão
 * e auditoria de gestão.
 * Qualquer mudança de prática (retenção, novo fornecedor, novo uso)
 * precisa atualizar esta página.
 */
export default function PrivacidadePage() {
  return (
    <div className="container">
      <article className="legal">
        <h1>Política de Privacidade — MoraVoz</h1>
        <p className="legal-updated">
          Última atualização: 17/12/2026 · Versão 2.1
        </p>
        <p>
          O MoraVoz é uma plataforma de portaria e controle de acesso:
          o visitante escaneia um código QR na entrada, fala por voz e
          vídeo com o morador e, se autorizado, o portão é aberto pelo
          aplicativo. Em casas de temporada, o hóspede abre o portão
          com uma senha temporária. Esta política explica, em
          linguagem simples, quais dados pessoais tratamos, para quê,
          com quem eles são compartilhados e quais são os seus
          direitos, conforme a Lei Geral de Proteção de Dados (LGPD —
          Lei nº 13.709/2018).
        </p>

        <h2>1. Quem é o responsável pelos seus dados</h2>
        <p>
          O controlador dos dados pessoais tratados pelo MoraVoz é{' '}
          <strong>Paulo Marcio Araújo da Silva</strong>, pessoa
          física, com endereço em São Miguel do Gostoso/RN.
        </p>
        <p>
          O canal para assuntos de privacidade (encarregado pelo
          tratamento de dados — DPO) é{' '}
          <a href="mailto:privacidade@moravoz.com.br">
            privacidade@moravoz.com.br
          </a>
          . Você também pode falar com o suporte pelo WhatsApp (84)
          99195-1244 ou pelo e-mail p.marciorive10@gmail.com.
        </p>
        <p>
          Em alguns casos, o condomínio, a residência ou a casa de
          temporada que contratou o MoraVoz também decide sobre os
          dados do próprio imóvel (por exemplo, quem são os moradores
          cadastrados). Nesses casos, a administração do imóvel
          responde pelas decisões dela, e o MoraVoz trata os dados
          para prestar o serviço.
        </p>

        <h2>2. Dados que tratamos</h2>
        <ul>
          <li>
            <strong>Dados da conta:</strong> nome, e-mail e, quando
            informado, telefone de quem usa a plataforma (morador,
            síndico, administrador, porteiro, técnico e gestor de
            casa de temporada), o papel de cada pessoa e o imóvel e a
            unidade a que ela está vinculada. A senha nunca é guardada
            em texto puro — guardamos apenas uma versão criptografada
            dela (hash).
          </li>
          <li>
            <strong>Dados do imóvel:</strong> nome, endereço,
            foto/logotipo, unidades e módulos de portão do
            condomínio, da residência ou da casa de temporada.
          </li>
          <li>
            <strong>Chamadas e visitas:</strong> quando um visitante
            chama pelo QR, registramos a data e a hora, a unidade
            chamada, quem atendeu e o resultado (atendida, recusada ou
            sem resposta).{' '}
            <strong>
              No momento, o MoraVoz não captura foto do visitante. Se
              esse recurso for ativado, a foto será usada apenas para
              identificar a visita e apagada em até 25 dias.
            </strong>{' '}
            <strong>A conversa de voz e vídeo não é gravada.</strong> A
            câmera do morador começa desligada e ele pode atender só
            com voz.
          </li>
          <li>
            <strong>Registros de acesso e do portão:</strong> cada
            abertura do portão gera um registro de quem comandou
            (morador, gestor, visitante com senha ou link), de onde,
            quando e para qual módulo. Esses registros não podem ser
            apagados nem alterados pelo painel ou pelo aplicativo
            dentro do prazo de retenção de 2 anos, para servirem como
            histórico confiável do imóvel.
          </li>
          <li>
            <strong>Senhas e links de acesso:</strong> em casas de
            temporada e para visitantes autorizados, guardamos as
            senhas de acesso criadas (só em forma criptografada), sua
            validade e os registros de uso. Nos links de visitante,
            guardamos o nome do visitante informado por quem criou o
            link e a validade.{' '}
            <strong>
              O WhatsApp e o e-mail do visitante não são guardados
            </strong>{' '}
            — servem só para enviar o link, quando o morador pede.
          </li>
          <li>
            <strong>Notificações:</strong> para avisar o morador de
            uma chamada no celular, guardamos o identificador de
            notificação (token push) do aparelho.
          </li>
          <li>
            <strong>Convites e e-mails:</strong> o e-mail de quem é
            convidado e os registros de envio dos e-mails do serviço
            (convite, primeiro acesso e recuperação de senha).
          </li>
          <li>
            <strong>Dados técnicos temporários:</strong> o endereço IP
            é usado de forma temporária para limitar tentativas
            repetidas de senha ou de código de acesso e prevenir
            abusos.
          </li>
        </ul>
        <p>
          Não tratamos dados para publicidade: não vendemos dados
          pessoais, não exibimos anúncios, não criamos perfis de
          consumo e{' '}
          <strong>
            não usamos imagem do visitante para reconhecimento facial
            ou biometria
          </strong>
          .
        </p>

        <h2>3. Para que usamos os dados (e a base legal)</h2>
        <ul>
          <li>
            Permitir o acesso à conta e identificar quem usa a
            plataforma — <em>execução de contrato</em>.
          </li>
          <li>
            Completar a chamada entre visitante e morador e abrir o
            portão quando autorizado — <em>execução de contrato</em>.
          </li>
          <li>
            Enviar notificações de chamada e e-mails do serviço —{' '}
            <em>execução de contrato</em>.
          </li>
          <li>
            Manter o histórico de visitas, chamadas, entradas e
            aberturas do portão para a segurança e a gestão do imóvel
            — <em>legítimo interesse</em> do imóvel e dos moradores, e{' '}
            <em>exercício regular de direitos</em> em caso de
            incidente.
          </li>
          <li>
            Se o recurso de foto do visitante for ativado no futuro,
            guardar a foto por até 25 dias para identificação de quem
            esteve na entrada — <em>legítimo interesse</em>{' '}
            (segurança do imóvel). Hoje esse recurso está desativado e
            nenhuma foto é capturada.
          </li>
          <li>
            Prevenir abusos, como tentativas repetidas de senha ou de
            código — <em>legítimo interesse</em> e segurança.
          </li>
          <li>
            Cumprir obrigações legais e responder a autoridades,
            quando exigido por lei — <em>obrigação legal</em>.
          </li>
        </ul>

        <h2>4. Quem pode ver os dados</h2>
        <p>
          Cada imóvel é isolado dos demais: um condomínio ou residência
          só enxerga os próprios moradores, visitas, chamadas e
          registros. Dentro do imóvel, o acesso depende do papel — o
          morador vê as chamadas da sua unidade; o síndico ou
          administrador vê a gestão do imóvel; o técnico só vê os
          imóveis que lhe foram atribuídos. O histórico fica visível
          apenas para as pessoas autorizadas daquele imóvel.
        </p>
        <p>
          Para funcionar, o MoraVoz usa fornecedores de tecnologia que
          tratam dados em nosso nome, somente para prestar o serviço:
        </p>
        <ul>
          <li>
            <strong>Hospedagem e banco de dados:</strong> Render
            (aplicação) e Neon (banco de dados). Os servidores ficam
            fora do Brasil (Estados Unidos), o que significa
            transferência internacional de dados, feita com
            fornecedores que adotam medidas de segurança compatíveis
            com a LGPD.
          </li>
          <li>
            <strong>E-mail do serviço:</strong> Resend, que recebe o
            endereço de destino e o conteúdo da mensagem.
          </li>
          <li>
            <strong>Notificações no celular:</strong> o serviço do
            sistema do aparelho (Firebase, no Android), que recebe o
            identificador do aparelho e o aviso da chamada.
          </li>
          <li>
            <strong>Chamada de voz e vídeo:</strong> a conversa é
            criptografada de ponta a ponta entre os aparelhos. Quando
            a rede exige um intermediário para a chamada funcionar, o
            áudio e o vídeo passam criptografados por servidores da
            Cloudflare (serviço TURN), sem serem gravados.
          </li>
          <li>
            <strong>Módulos de portão:</strong> dependendo do módulo
            instalado, o comando de abertura passa pela nuvem do
            fabricante — por exemplo, módulos Intelbras operam pela
            nuvem Tuya — ou por um servidor de mensagens MQTT. Esses
            serviços recebem o comando e o estado do módulo, não os
            dados da sua conta.
          </li>
        </ul>
        <p>
          Não compartilhamos dados pessoais com terceiros para fins de
          marketing.
        </p>

        <h2>5. Por quanto tempo guardamos</h2>
        <p>
          Registros de chamadas, visitas, entradas e aberturas do
          portão e auditoria de gestão: guardados por 2 anos e
          apagados automaticamente depois desse prazo. No momento, o
          MoraVoz não captura foto do visitante; se esse recurso for
          ativado, a foto será apagada em até 25 dias. Os dados da conta e
          do imóvel não são apagados por este prazo — permanecem
          enquanto a conta e o imóvel existirem.
        </p>
        <ul>
          <li>
            <strong>Foto do visitante:</strong> recurso desativado no
            momento — nenhuma foto é capturada. Se for ativado, a foto
            será apagada automaticamente em até 25 dias; o registro da chamada (data,
            hora, unidade e quem atendeu) permanece dentro do prazo
            de retenção de 2 anos.
          </li>
          <li>
            <strong>Dados da conta:</strong> enquanto a conta existir.
            Ao excluir a conta, nome, e-mail, telefone e vínculos são
            removidos (seção 8).
          </li>
          <li>
            <strong>Senhas e links de acesso:</strong> deixam de
            funcionar ao vencer ou serem revogados; o registro de uso
            permanece no histórico do imóvel dentro do prazo de
            retenção de 2 anos.
          </li>
          <li>
            <strong>Token de notificação:</strong> enquanto o aparelho
            estiver vinculado à conta; é apagado ao sair de todos os
            aparelhos ou excluir a conta.
          </li>
        </ul>

        <h2>6. Cookies e armazenamento no navegador</h2>
        <p>
          O painel web não usa cookies de rastreamento nem de
          publicidade. Para manter você conectado, ele guarda no
          armazenamento local do navegador apenas os dados da sessão
          e, quando você usa o seletor de portões, qual módulo foi
          usado por último naquele imóvel. Sair da conta apaga os
          dados da sessão desse navegador.
        </p>

        <h2>7. Segurança</h2>
        <p>
          O acesso exige e-mail e senha (guardada com hash forte),
          cada pessoa só enxerga o que o seu papel permite e cada
          imóvel é isolado dos outros. Senhas de acesso e links de
          visitante são guardados apenas em forma criptografada
          (hash), as conexões são criptografadas (HTTPS) e há limites
          de tentativas contra adivinhação de senha e de código. Você
          pode trocar a sua senha e encerrar todas as sessões na
          página Minha conta ou no aplicativo. Nenhum sistema é
          totalmente à prova de falhas: se suspeitar de acesso
          indevido, troque a senha, encerre as sessões e fale com o
          suporte.
        </p>

        <h2>8. Seus direitos (LGPD)</h2>
        <p>Você pode pedir, a qualquer momento e gratuitamente:</p>
        <ul>
          <li>confirmar se tratamos dados seus e acessar esses dados;</li>
          <li>
            corrigir dados incompletos, incorretos ou desatualizados —
            o nome pode ser corrigido direto na página da conta;
          </li>
          <li>
            a portabilidade dos dados — a exportação em formato JSON
            na sua conta atende a esse pedido;
          </li>
          <li>
            a anonimização, o bloqueio ou a eliminação de dados
            desnecessários ou tratados em desacordo com a LGPD;
          </li>
          <li>
            a exclusão dos seus dados pessoais, observadas as exceções
            da lei;
          </li>
          <li>
            informações sobre com quem os dados foram compartilhados;
          </li>
          <li>revogar um consentimento que você tenha dado;</li>
          <li>
            se opor a um tratamento feito em desacordo com a LGPD;
          </li>
          <li>
            peticionar à Autoridade Nacional de Proteção de Dados
            (ANPD).
          </li>
        </ul>
        <p>
          Acesso, portabilidade e exclusão você faz direto na sua
          conta, sem precisar pedir: em Minha conta no painel, ou na
          aba Mais do aplicativo, estão{' '}
          <strong>Exportar meus dados</strong> e{' '}
          <strong>Excluir conta</strong> (com confirmação por senha).
          Ao excluir, o seu nome, e-mail, telefone e vínculos são
          removidos, todas as sessões são encerradas, o token de
          notificação é apagado e os links e senhas de acesso criados
          por você são revogados. Se você for o único administrador
          de um imóvel, será preciso convidar outro administrador
          antes; a conta proprietária da plataforma não pode ser
          excluída por esse caminho.
        </p>
        <p>
          Um aviso importante sobre exclusão: os registros históricos
          do imóvel — chamadas, entradas, aberturas do portão e
          auditoria das ações de gestão — fazem parte do histórico de
          segurança e{' '}
          <strong>
            podem ser mantidos mesmo após a exclusão da conta
          </strong>
          , dentro do prazo de retenção de 2 anos, ligados a um
          identificador anonimizado, por obrigação legal, para o
          exercício de direitos ou para a segurança dos moradores,
          conforme as exceções da LGPD. Isso inclui o nome registrado
          nas ações de gestão que você realizou como administrador.
          Nesses casos, explicaremos o que foi excluído e o que
          precisou ser mantido, e por quê.
        </p>
        <p>
          Para os demais direitos, fale com o encarregado pelo canal
          da seção 1. Podemos pedir uma confirmação de identidade
          antes de atender ao pedido, para proteger a sua conta.
          Respondemos nos prazos da LGPD (em regra, até 15 dias para
          confirmação e acesso).
        </p>

        <h2>9. Visitantes e hóspedes</h2>
        <p>
          Se você é visitante e chamou um morador pelo código QR,
          registramos a data, a hora e o resultado da chamada no
          histórico daquele imóvel. No momento, o MoraVoz não captura
          foto do visitante; se esse recurso for ativado, a foto será
          usada apenas para identificar a visita e apagada em até 25
          dias. Se você entrou com senha ou link de
          visitante, o registro da abertura (data e hora) fica no
          histórico do imóvel. Você não precisa instalar aplicativo
          nem criar conta. Para pedir acesso ou exclusão dos seus
          dados, fale com o encarregado (seção 1) ou com a
          administração do imóvel que você visitou.
        </p>

        <h2>10. Crianças e adolescentes</h2>
        <p>
          As contas do MoraVoz são de pessoas adultas responsáveis
          pelo imóvel ou pela unidade. Dados de crianças e
          adolescentes só são tratados quando cadastrados como
          dependentes pela família ou quando aparecem como visitantes,
          sempre no melhor interesse do menor e com o consentimento de
          pelo menos um dos pais ou responsável legal, conforme o art.
          14 da LGPD. Se você identificar dado de menor tratado sem
          essa base, avise o encarregado para providenciarmos a
          remoção.
        </p>

        <h2>11. Mudanças nesta política</h2>
        <p>
          Se esta política mudar, a nova versão será publicada nesta
          página, com data e número de versão no topo. Mudanças
          relevantes serão avisadas no painel, no aplicativo ou por
          e-mail, antes de entrarem em vigor quando a lei exigir.
        </p>

        <p className="legal-links">
          <Link href="/termos">Termos de Uso</Link>
          <SupportLink />
        </p>
      </article>
    </div>
  );
}
