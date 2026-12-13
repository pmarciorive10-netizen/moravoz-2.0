import PropertyTypePage from '@/components/owner/property-type-page';

export default function CondominiosPage() {
  return (
    <PropertyTypePage
      type="condominium"
      title="Condomínios"
      subtitle="Toque num cartão para ver unidades, moradores e módulos."
      emptyText="Ainda não há condomínios cadastrados."
    />
  );
}
