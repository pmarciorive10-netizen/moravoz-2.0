import type { Metadata } from 'next';
import Link from 'next/link';
import SupportLink from '@/components/support-link';

export const metadata: Metadata = {
  title: 'Termos de Uso — MoraVoz',
  description: 'Condições de uso da plataforma MoraVoz.',
};

/**
 * Termos de Uso (página pública), versão 2.0 de 14/12/2026.
 * Descreve o serviço como ele é hoje — inclusive a dependência de
 * internet, energia e dos módulos de portão para a abertura
 * funcionar, e a retenção de 2 anos dos registros históricos (foto
 * do visitante: 25 dias).
 */
export default function TermosPage() {
  return (
    <div className="container">
      <article className="legal">
        <h1>Termos de Uso — MoraVoz</h1>
        <p className="legal-updated">
          Última atualização: 14/12/2026 · Versão 2.0
        </p>
        <p>
          Estes termos regem o uso do MoraVoz, plataforma de portaria e
          controle de acesso de Paulo Marcio Araújo da Silva, pessoa
          física, de São Miguel do Gostoso/RN, para condomínios,
          residências e casas de temporada. Ao usar o painel, o
          aplicativo ou a página do visitante, você concorda com estes
          termos e com a{' '}
          <Link href="/privacidade">Política de Privacidade</Link>.
          Para ter uma conta, você precisa ser maior de 18 anos ou
          estar representado na forma da lei.
        </p>

        <h2>1. O serviço</h2>
        <p>
          O MoraVoz permite que um visitante, ao escanear o código QR
          na entrada do imóvel, faça uma chamada de voz e vídeo (ou só
          voz) para o morador, que pode autorizar a abertura do portão
          pelo aplicativo. A plataforma também oferece o painel de
          gestão do imóvel, o histórico de visitas, chamadas e
          entradas, convites para moradores e administradores e, em
          casas de temporada e para visitantes autorizados, senhas e
          links temporários de acesso ao portão. O gestor de casa de
          temporada gerencia as senhas dos hóspedes e pode abrir o
          portão pelo aplicativo; ele não recebe chamadas de
          visitantes.
        </p>
        <p>
          Quem contrata o MoraVoz para um imóvel é o responsável por
          cadastrar os moradores e administradores daquele imóvel e
          por manter esses cadastros atualizados, inclusive removendo
          quem não deve mais ter acesso. As condições comerciais
          (plano, valores, limites e prazos) são as combinadas na
          contratação do imóvel.
        </p>

        <h2>2. Sua conta</h2>
        <ul>
          <li>
            O acesso é pessoal, com e-mail e senha. Não compartilhe a
            sua senha nem permita que outra pessoa use a sua conta.
          </li>
          <li>
            Você é responsável pelas ações feitas com a sua conta,
            incluindo aberturas do portão comandadas por ela.
          </li>
          <li>
            Mantenha nome e e-mail corretos. Se suspeitar que alguém
            acessou a sua conta, troque a senha, encerre todas as
            sessões na página Minha conta ou no aplicativo, e avise o
            suporte e a administração do imóvel.
          </li>
          <li>
            Senhas e links de acesso de visitante e de casa de
            temporada são pessoais e temporários: quem cria é
            responsável por compartilhá-los só com quem deve entrar,
            pelo prazo necessário, e por revogá-los quando não forem
            mais necessários.
          </li>
        </ul>

        <h2>3. Uso aceitável</h2>
        <p>É proibido usar o MoraVoz para:</p>
        <ul>
          <li>
            abrir ou tentar abrir portões de imóveis aos quais você
            não tem acesso autorizado;
          </li>
          <li>
            acessar dados de outro imóvel, de outra unidade ou de
            outra pessoa;
          </li>
          <li>
            tentar adivinhar senhas ou códigos de acesso, ou contornar
            os limites de tentativas;
          </li>
          <li>
            interferir no funcionamento da plataforma, dos módulos de
            portão ou das chamadas de outras pessoas;
          </li>
          <li>
            usar a chamada do visitante para assédio, trotes ou
            qualquer fim ilícito;
          </li>
          <li>
            copiar, revender ou explorar a plataforma fora do uso
            contratado.
          </li>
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
          pelo aplicativo. O registro de que o comando foi enviado não
          garante, por si só, que o portão abriu fisicamente — confira
          sempre o resultado no local.
        </p>
        <p>
          O MoraVoz é uma ferramenta de comunicação e de controle de
          acesso — ele não substitui fechaduras, portaria física,
          vigilância nem serviços de emergência. Em uma emergência,
          ligue para os serviços públicos de emergência (190, 192,
          193). Mantenha sempre uma forma alternativa de entrar no
          imóvel (chave, controle ou portaria), sem depender só do
          aplicativo.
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
          conta ou de senhas e links compartilhados pelo próprio
          usuário; falta de internet, de energia ou falha de
          equipamentos do imóvel ou de terceiros; decisão do morador
          ou do gestor de autorizar ou não a entrada de um visitante
          ou hóspede; e indisponibilidade temporária do serviço. Nada
          nestes termos limita direitos que a lei garante a você,
          incluindo os do Código de Defesa do Consumidor quando
          aplicável.
        </p>

        <h2>6. Propriedade intelectual</h2>
        <p>
          A plataforma MoraVoz, seu nome, logotipo e software pertencem
          a Paulo Marcio Araújo da Silva. A contratação concede apenas
          o direito de uso do serviço no imóvel contratado, sem
          transferência de propriedade sobre a plataforma. Os dados do
          imóvel e dos moradores pertencem aos respectivos titulares e
          são tratados conforme a{' '}
          <Link href="/privacidade">Política de Privacidade</Link>.
        </p>

        <h2>7. Encerramento e exclusão de conta</h2>
        <p>
          A administração do imóvel pode remover o seu vínculo com
          aquele imóvel, e o contrato do imóvel pode ser encerrado
          conforme as condições combinadas na contratação. Você pode
          excluir a sua conta a qualquer momento em Minha conta no
          painel ou na aba Mais do aplicativo, com confirmação por
          senha: nome, e-mail, telefone e vínculos são removidos, as
          sessões são encerradas e as senhas e links criados por você
          são revogados. Os registros históricos do imóvel (visitas,
          chamadas, entradas, aberturas e auditoria) podem ser
          mantidos de forma anonimizada dentro do prazo de retenção
          de 2 anos, conforme a{' '}
          <Link href="/privacidade">Política de Privacidade</Link> — a
          foto do visitante é apagada antes, aos 25 dias. A conta
          proprietária da plataforma e o único administrador de um
          imóvel têm regras próprias descritas na Política de
          Privacidade.
        </p>

        <h2>8. Mudanças nestes termos</h2>
        <p>
          Podemos atualizar estes termos. A nova versão será publicada
          nesta página, com data e número de versão no topo, e
          mudanças relevantes serão avisadas no painel, no aplicativo
          ou por e-mail. Continuar usando o MoraVoz depois da mudança
          significa concordar com a nova versão.
        </p>

        <h2>9. Lei aplicável, foro e contato</h2>
        <p>
          Estes termos são regidos pelas leis do Brasil. Fica eleito o
          foro da comarca de São Miguel do Gostoso/RN para resolver
          disputas, sem prejuízo do direito do consumidor de demandar
          no foro do seu domicílio, quando aplicável. Para dúvidas
          sobre estes termos ou sobre a sua conta, fale com o suporte
          pelo WhatsApp (84) 99424-6797 ou pelo e-mail
          p.marciorive10@gmail.com.
        </p>

        <p className="legal-links">
          <Link href="/privacidade">Política de Privacidade</Link>
          <SupportLink />
        </p>
      </article>
    </div>
  );
}
