import type { Metadata } from 'next';
import Link from 'next/link';
import SupportLink from '@/components/support-link';

export const metadata: Metadata = {
  title: 'Política de Privacidade — MoraVoz',
  description:
    'Como o MoraVoz trata os dados pessoais de moradores, administradores e visitantes.',
};

/**
 * Política de Privacidade (página pública). O texto descreve as
 * práticas reais da plataforma hoje — inclusive a retenção de 25
 * dias da foto do visitante e os registros de acesso mantidos por
 * tempo indeterminado.
 * Qualquer mudança de prática (retenção, novo fornecedor, novo uso)
 * precisa atualizar esta página.
 */
export default function PrivacidadePage() {
  return (
    <div className="container">
      <article className="legal">
        <h1>Política de Privacidade</h1>
        <p className="legal-updated">
          Última atualização: 13 de dezembro de 2026.
        </p>
        <p>
          O MoraVoz é uma plataforma de portaria e controle de acesso:
          o visitante escaneia um código QR na entrada, fala por voz e
          vídeo com o morador e, se autorizado, o portão é aberto pelo
          aplicativo. Esta política explica, em linguagem simples,
          quais dados pessoais tratamos, para quê, com quem eles são
          compartilhados e quais são os seus direitos, conforme a Lei
          Geral de Proteção de Dados (LGPD).
        </p>

        <h2>1. Dados que tratamos</h2>
        <ul>
          <li>
            <strong>Dados da conta:</strong> nome e email de quem usa a
            plataforma (morador, síndico, administrador, porteiro e
            técnico), o papel de cada pessoa e o imóvel e a unidade a
            que ela está vinculada. A senha não é guardada em texto
            puro.
          </li>
          <li>
            <strong>Dados do imóvel:</strong> nome e endereço do
            condomínio, da residência ou da casa de temporada, suas
            unidades e os módulos de portão instalados.
          </li>
          <li>
            <strong>Chamadas e visitas:</strong> quando um visitante
            chama pelo QR, registramos a data e a hora, a unidade
            chamada, quem atendeu e o resultado (atendida, recusada ou
            sem resposta). Durante uma chamada atendida, uma foto do
            visitante é capturada automaticamente e guardada junto ao
            registro da chamada.
          </li>
          <li>
            <strong>Registros de acesso e do portão:</strong> cada
            abertura do portão gera um registro de quem comandou, de
            onde (aplicativo, painel ou código de acesso), quando e
            para qual módulo. Esses registros são somente de leitura
            para os usuários: não podem ser apagados nem alterados
            pelo painel ou pelo aplicativo, justamente para servirem
            como histórico confiável do imóvel.
          </li>
          <li>
            <strong>Códigos de acesso:</strong> em casas de temporada e
            para visitantes autorizados, guardamos os códigos de
            acesso criados, sua validade e os registros de uso.
          </li>
          <li>
            <strong>Notificações:</strong> para avisar o morador de
            uma chamada no celular, guardamos o identificador de
            notificação (token push) do aparelho.
          </li>
          <li>
            <strong>Convites e emails:</strong> o email de quem é
            convidado para a plataforma e os registros de envio de
            emails transacionais (convite, primeiro acesso e
            recuperação de senha).
          </li>
        </ul>
        <p>
          Não tratamos dados para publicidade: não vendemos dados
          pessoais, não exibimos anúncios e não usamos os seus dados
          para criar perfis de consumo.
        </p>

        <h2>2. Para que usamos os dados</h2>
        <ul>
          <li>permitir o acesso à conta e identificar quem está usando a plataforma;</li>
          <li>completar a chamada entre visitante e morador e abrir o portão quando autorizado;</li>
          <li>enviar notificações de chamada e emails de convite e de recuperação de senha;</li>
          <li>manter o histórico de visitas, chamadas e aberturas do portão para a segurança e a gestão do imóvel;</li>
          <li>prevenir abusos, como tentativas repetidas de senha ou de código de acesso;</li>
          <li>cumprir obrigações legais e responder a pedidos das autoridades, quando exigido por lei.</li>
        </ul>

        <h2>3. Quem pode ver os dados</h2>
        <p>
          Cada imóvel é isolado dos demais: um condomínio ou residência
          só enxerga os próprios moradores, visitas, chamadas e
          registros. Dentro do imóvel, o acesso depende do papel — por
          exemplo, o morador vê as chamadas da sua unidade, e o síndico
          ou administrador vê a gestão do imóvel. A foto do visitante e
          o histórico de chamadas ficam visíveis apenas para as
          pessoas autorizadas daquele imóvel.
        </p>
        <p>
          Para funcionar, o MoraVoz usa fornecedores de tecnologia que
          tratam dados em nosso nome, somente para prestar o serviço:
        </p>
        <ul>
          <li>
            <strong>Email transacional:</strong> os emails de convite e
            de recuperação de senha são enviados pelo serviço Resend,
            que recebe o endereço de destino e o conteúdo da mensagem.
          </li>
          <li>
            <strong>Módulos de portão:</strong> dependendo do módulo
            instalado, o comando de abertura passa pela nuvem do
            fabricante — por exemplo, módulos Intelbras operam pela
            nuvem Tuya — ou por um servidor de mensagens MQTT. Esses
            serviços recebem o comando e o estado do módulo, não os
            dados da sua conta.
          </li>
          <li>
            <strong>Notificações no celular:</strong> o aviso de
            chamada é entregue pelo serviço de notificações do sistema
            do aparelho (por exemplo, o Firebase, no Android), que
            recebe o identificador do aparelho e o aviso da chamada.
          </li>
          <li>
            <strong>Hospedagem:</strong> a plataforma e o banco de
            dados rodam em provedores de hospedagem em nuvem, com
            acesso restrito à operação do serviço.
          </li>
        </ul>

        <h2>4. Por quanto tempo guardamos</h2>
        <p>
          A foto do visitante guardada junto ao registro da chamada é
          mantida por <strong>25 dias</strong> e depois apagada
          automaticamente; o registro da chamada (data, hora, unidade
          e quem atendeu) permanece. Sendo direto sobre o resto: os
          registros de acesso, de chamadas e de aberturas do portão
          são mantidos por tempo indeterminado, sem prazo automático
          de exclusão. Eles fazem parte do histórico de segurança do
          imóvel e, por desenho, não podem ser apagados pelos
          usuários do painel ou do aplicativo.
        </p>
        <p>
          Os dados da conta (nome, email e vínculos) são mantidos
          enquanto a conta existir. Códigos de acesso vencidos ou
          revogados deixam de funcionar, mas o registro de uso deles
          permanece no histórico. Se os prazos de retenção mudarem,
          esta política será atualizada.
        </p>

        <h2>5. Cookies e armazenamento no navegador</h2>
        <p>
          O painel web não usa cookies de rastreamento nem de
          publicidade. Para manter você conectado, ele guarda no
          armazenamento local do seu navegador apenas os dados da
          sessão (os tokens de acesso) e, quando você usa o seletor de
          portões, qual módulo foi usado por último naquele imóvel.
          Sair da conta apaga os dados da sessão desse navegador.
        </p>

        <h2>6. Segurança</h2>
        <p>
          O acesso exige email e senha, cada pessoa só enxerga o que o
          seu papel permite e cada imóvel é isolado dos outros. Você
          pode trocar a sua senha e encerrar todas as sessões da conta
          na página <Link href="/painel/conta">Minha conta</Link>.
          Nenhum sistema é totalmente à prova de falhas: se você
          suspeitar de acesso indevido, troque a senha, encerre as
          sessões e fale com o suporte.
        </p>

        <h2>7. Seus direitos (LGPD)</h2>
        <p>
          Você pode pedir, a qualquer momento e gratuitamente:
        </p>
        <ul>
          <li>confirmar se tratamos dados seus e acessar esses dados;</li>
          <li>corrigir dados incompletos, incorretos ou desatualizados — o seu nome pode ser corrigido direto na página da conta;</li>
          <li>a exclusão dos seus dados pessoais, observadas as exceções da lei;</li>
          <li>informações sobre com quem os dados foram compartilhados;</li>
          <li>se opor a um tratamento feito em desacordo com a LGPD.</li>
        </ul>
        <p>
          Acesso e exclusão você faz direto na sua conta, sem
          precisar pedir: em <Link href="/painel/conta">Minha conta</Link>{' '}
          no painel, ou na aba Mais do aplicativo, estão{' '}
          <strong>Exportar meus dados</strong> (uma cópia dos seus
          dados pessoais em formato JSON) e{' '}
          <strong>Excluir conta</strong> (com confirmação por senha).
          Ao excluir, o seu nome, e-mail e vínculos são removidos,
          todas as sessões são encerradas e os links e códigos de
          acesso criados por você são revogados. Se você for o único
          administrador de um imóvel, será preciso convidar outro
          administrador antes; a conta proprietária da plataforma
          não pode ser excluída por esse caminho.
        </p>
        <p>
          Para os demais direitos, fale com o suporte pelo canal
          indicado no painel ou no aplicativo
          <SupportLink prefix=" (" suffix=")" />. Podemos pedir uma confirmação de identidade
          antes de atender ao pedido, para proteger a sua conta.
        </p>
        <p>
          Um aviso importante sobre exclusão: os registros de acesso,
          de chamadas e de aberturas do portão — incluindo a foto do
          visitante ligada a uma chamada — fazem parte do histórico de
          segurança do imóvel e podem precisar ser mantidos mesmo após
          um pedido de exclusão, por obrigação legal, para o exercício
          de direitos ou para a segurança de moradores e do próprio
          imóvel, conforme as exceções previstas na LGPD. Nesses
          casos, explicaremos o que foi excluído e o que precisou ser
          mantido, e por quê.
        </p>

        <h2>8. Visitantes</h2>
        <p>
          Se você é visitante e chamou um morador pelo código QR, a sua
          imagem pode ter sido capturada durante a chamada atendida e
          guardada no histórico daquele imóvel, como descrito acima.
          Você não precisa instalar aplicativo nem criar conta para
          chamar. Para pedir acesso ou exclusão dessa imagem, fale com
          o suporte pelo canal indicado no painel ou no aplicativo, ou
          com a administração do imóvel que você visitou.
        </p>

        <h2>9. Mudanças nesta política</h2>
        <p>
          Se esta política mudar, a nova versão será publicada nesta
          página, com a data de atualização no topo. Mudanças
          relevantes serão avisadas no painel ou por email.
        </p>

        <p className="legal-links">
          <Link href="/termos">Termos de Uso</Link>
          <SupportLink />
        </p>
      </article>
    </div>
  );
}
