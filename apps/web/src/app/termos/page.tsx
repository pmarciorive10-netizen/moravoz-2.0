import type { Metadata } from 'next';
import Link from 'next/link';
import SupportLink from '@/components/support-link';

export const metadata: Metadata = {
  title: 'Termos de Uso — MoraVoz',
  description: 'Condições de uso da plataforma MoraVoz.',
};

/**
 * Termos de Uso (página pública). Descreve o serviço como ele é
 * hoje — inclusive a dependência de internet, energia e dos módulos
 * de portão para a abertura funcionar.
 */
export default function TermosPage() {
  return (
    <div className="container">
      <article className="legal">
        <h1>Termos de Uso</h1>
        <p className="legal-updated">
          Última atualização: 12 de dezembro de 2026.
        </p>
        <p>
          Estes termos regem o uso do MoraVoz, plataforma de portaria e
          controle de acesso para condomínios, residências e casas de
          temporada. Ao usar o painel, o aplicativo ou a página do
          visitante, você concorda com estes termos e com a{' '}
          <Link href="/privacidade">Política de Privacidade</Link>.
        </p>

        <h2>1. O serviço</h2>
        <p>
          O MoraVoz permite que um visitante, ao escanear o código QR
          na entrada do imóvel, faça uma chamada de voz e vídeo para o
          morador, que pode autorizar a abertura do portão pelo
          aplicativo. A plataforma também oferece o painel de gestão
          do imóvel, o histórico de visitas e chamadas, convites para
          moradores e, em casas de temporada e para visitantes
          autorizados, códigos de acesso temporários para o portão.
        </p>
        <p>
          Quem contrata o MoraVoz para um imóvel é o responsável por
          cadastrar os moradores e administradores daquele imóvel e
          por manter esses cadastros atualizados. As condições
          comerciais do plano contratado (valores, limites e prazos)
          são as combinadas na contratação do imóvel.
        </p>

        <h2>2. Sua conta</h2>
        <ul>
          <li>
            O acesso é pessoal, com email e senha. Não compartilhe a
            sua senha nem permita que outra pessoa use a sua conta.
          </li>
          <li>
            Você é responsável pelas ações feitas com a sua conta,
            incluindo aberturas do portão comandadas por ela.
          </li>
          <li>
            Mantenha o seu nome e email corretos. Se suspeitar que
            alguém acessou a sua conta, troque a senha e encerre todas
            as sessões na página{' '}
            <Link href="/painel/conta">Minha conta</Link>, e avise o
            suporte e a administração do imóvel.
          </li>
          <li>
            Códigos de acesso de visitante e de casa de temporada são
            pessoais e temporários: quem cria um código é responsável
            por compartilhá-lo só com quem deve entrar e por revogá-lo
            quando não for mais necessário.
          </li>
        </ul>

        <h2>3. Uso aceitável</h2>
        <p>É proibido usar o MoraVoz para:</p>
        <ul>
          <li>abrir ou tentar abrir portões de imóveis aos quais você não tem acesso autorizado;</li>
          <li>acessar dados de outro imóvel, de outra unidade ou de outra pessoa;</li>
          <li>tentar adivinhar senhas ou códigos de acesso, ou contornar os limites de tentativas;</li>
          <li>interferir no funcionamento da plataforma, dos módulos de portão ou das chamadas de outras pessoas;</li>
          <li>usar a chamada do visitante para assédio, trotes ou qualquer fim ilícito;</li>
          <li>copiar, revender ou explorar a plataforma fora do uso contratado.</li>
        </ul>
        <p>
          O descumprimento pode levar à suspensão ou ao encerramento
          da conta e do acesso ao imóvel, sem prejuízo das medidas
          legais cabíveis.
        </p>

        <h2>4. Disponibilidade e limites do serviço</h2>
        <p>
          Fazemos o melhor esforço para manter o MoraVoz disponível,
          mas o serviço depende de fatores fora do nosso controle: a
          internet e a energia elétrica do imóvel, o celular do
          morador, o módulo de portão instalado e os serviços de
          terceiros envolvidos (como a nuvem do fabricante do módulo e
          as notificações do celular). Sem internet ou sem energia no
          imóvel, a chamada pode não chegar e o portão pode não abrir
          pelo aplicativo.
        </p>
        <p>
          O MoraVoz é uma ferramenta de comunicação e de controle de
          acesso — ele não substitui fechaduras, portaria física,
          vigilância nem serviços de emergência. Em uma emergência,
          ligue para os serviços públicos de emergência. Mantenha
          sempre uma forma alternativa de entrar no imóvel (chave,
          controle ou portaria), sem depender só do aplicativo.
        </p>
        <p>
          Podemos fazer manutenções e atualizações que interrompam o
          serviço temporariamente, procurando avisar com antecedência
          quando a interrupção for programada e relevante.
        </p>

        <h2>5. Responsabilidade</h2>
        <p>
          Na máxima extensão permitida pela lei, o MoraVoz não se
          responsabiliza por danos decorrentes de: uso indevido da
          conta ou de códigos de acesso compartilhados pelo próprio
          usuário; falta de internet, de energia ou falha de
          equipamentos do imóvel ou de terceiros; decisão do morador
          de autorizar ou não a entrada de um visitante; e
          indisponibilidade temporária do serviço. Nada nestes termos
          limita direitos que a lei garante a você, incluindo os do
          Código de Defesa do Consumidor quando aplicável.
        </p>

        <h2>6. Encerramento</h2>
        <p>
          A administração do imóvel pode remover o seu vínculo com
          aquele imóvel, e o contrato do imóvel pode ser encerrado
          conforme as condições combinadas na contratação. Com o fim
          do acesso, os registros históricos do imóvel (visitas,
          chamadas e aberturas) podem ser mantidos conforme a{' '}
          <Link href="/privacidade">Política de Privacidade</Link>.
        </p>

        <h2>7. Mudanças nestes termos</h2>
        <p>
          Podemos atualizar estes termos. A nova versão será publicada
          nesta página, com a data de atualização no topo, e mudanças
          relevantes serão avisadas no painel ou por email. Continuar
          usando o MoraVoz depois da mudança significa concordar com a
          nova versão.
        </p>

        <h2>8. Lei aplicável e contato</h2>
        <p>
          Estes termos são regidos pelas leis do Brasil. Para dúvidas
          sobre estes termos ou sobre a sua conta, fale com o suporte
          pelo canal indicado no painel ou no aplicativo
          <SupportLink prefix=" (" suffix=")" />.
        </p>

        <p className="legal-links">
          <Link href="/privacidade">Política de Privacidade</Link>
          <SupportLink />
        </p>
      </article>
    </div>
  );
}
