export default function HomePage() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-100">
      <div className="text-center">
        <h1 className="text-5xl font-bold text-blue-700">
          PowerPeople
        </h1>

        <p className="mt-4 text-lg text-gray-600">
          Employee Onboarding Portal
        </p>

        <button className="mt-8 rounded-lg bg-blue-600 px-6 py-3 font-semibold text-white transition hover:bg-blue-700">
          Start Onboarding
        </button>
      </div>
    </main>
  );
}