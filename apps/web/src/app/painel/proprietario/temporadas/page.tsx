import PropertyTypePage from '@/components/owner/property-type-page';

export default function TemporadasPage() {
  return (
    <PropertyTypePage
      type="seasonal_house"
      title="Casas de temporada"
      subtitle="Aluguer por diária ou temporada."
      emptyText="Ainda não há casas de temporada cadastradas."
    />
  );
}
