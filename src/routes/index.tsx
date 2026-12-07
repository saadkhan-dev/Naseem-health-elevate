/**
 * Public marketing landing page — URL "/" (no auth, fully public).
 *
 * Single long-scroll page composed from src/components/landing/* (hero, stats,
 * about, featured video, services, booking CTA, dark product/disease/video/
 * review wraps, contact, floating dock) and src/components/site/* (Nav,
 * ConsultationProducts, DiseasesSection, VideoGallery, ReviewsSection, Footer).
 *
 * Head carries SEO meta plus a schema.org @graph (WebSite / MedicalClinic /
 * Person) for the clinic; canonical points at https://rahathomeophysioclinic.com/.
 * The booking section anchor is "#booking" (deep-linked from the patient
 * dashboard) and the video section "#video-consultation".
 *
 * Related: src/components/landing/*, src/components/site/*, src/routes/booking.tsx.
 */
import { useEffect } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { getPublicSiteUrl } from "@/lib/site-url";
import { Nav } from "@/components/site/Nav";
import { ScrollProgressHUD } from "@/components/landing/ScrollProgressHUD";
import { BackgroundAura } from "@/components/landing/BackgroundAura";
import { LandingHero } from "@/components/landing/LandingHero";
import { ClinicStatsBar } from "@/components/landing/ClinicStatsBar";
import { AboutSection } from "@/components/landing/AboutSection";
import { FeaturedVideoSection } from "@/components/landing/FeaturedVideoSection";
import { LandingServicesSection } from "@/components/landing/LandingServicesSection";
import { LandingBookingSection } from "@/components/landing/LandingBookingSection";
import { LandingDarkWrap } from "@/components/landing/LandingDarkWrap";
import { ContactSection } from "@/components/landing/ContactSection";
import { FloatingDock } from "@/components/landing/FloatingDock";
import { ConsultationProducts } from "@/components/site/ConsultationProducts";
import { DiseasesSection } from "@/components/site/DiseasesSection";
import { VideoGallery } from "@/components/site/VideoGallery";
import { ReviewsSection } from "@/components/site/ReviewsSection";
import { SiteFooter } from "@/components/site/SiteFooter";

export const Route = createFileRoute("/")({
  head: () => {
    const siteOrigin = getPublicSiteUrl("/")?.replace(/\/$/, "");
    const canonical = siteOrigin ? `${siteOrigin}/` : undefined;
    const websiteId = siteOrigin ? `${siteOrigin}/#website` : undefined;
    const clinicId = siteOrigin ? `${siteOrigin}/#clinic` : undefined;
    const doctorId = siteOrigin ? `${siteOrigin}/#doctor` : undefined;
    const aboutUrl = siteOrigin ? `${siteOrigin}/about` : undefined;

    return {
      meta: [
        {
          title: "Homeopathic & Physiotherapy Clinic in Karachi | Rahat Homeo Physio Clinic",
        },
        {
          name: "description",
          content:
            "Rahat Homeo Physio Clinic in Karachi offers homeopathic treatment and physiotherapy by Dr. Naseem Ahmed Khan. Book an appointment or online video consultation today.",
        },
        {
          property: "og:title",
          content: "Homeopathic & Physiotherapy Clinic in Karachi | Rahat Homeo Physio Clinic",
        },
        {
          property: "og:description",
          content:
            "Natural homeopathic treatment and physiotherapy in Karachi with Dr. Naseem Ahmed Khan. Book appointments and video consultations online.",
        },
        ...(siteOrigin
          ? [
              {
                "script:ld+json": {
                  "@context": "https://schema.org",
                  "@graph": [
                    {
                      "@type": "WebSite",
                      "@id": websiteId,
                      url: canonical,
                      name: "Rahat Homeo Physio Clinic",
                      inLanguage: "en",
                      publisher: { "@id": clinicId },
                    },
                    {
                      "@type": "MedicalClinic",
                      "@id": clinicId,
                      name: "Rahat Homeo Physio Clinic",
                      alternateName: "Rahat Homeopathic & Physiotherapy Clinic",
                      url: canonical,
                      telephone: "+92 315 2968384",
                      email: "rahatphysio9@gmail.com",
                      address: {
                        "@type": "PostalAddress",
                        streetAddress:
                          "11C2 North Karachi (Dr. Naseem Ahmed), Street Sir Syed Town",
                        addressLocality: "Karachi",
                        addressRegion: "Sindh",
                        postalCode: "75850",
                        addressCountry: "PK",
                      },
                      geo: {
                        "@type": "GeoCoordinates",
                        latitude: 24.9696921,
                        longitude: 67.0605883,
                      },
                      areaServed: [{ "@type": "City", name: "Karachi" }],
                      openingHoursSpecification: [
                        {
                          "@type": "OpeningHoursSpecification",
                          dayOfWeek: ["Sunday"],
                          opens: "11:00",
                          closes: "13:00",
                        },
                        {
                          "@type": "OpeningHoursSpecification",
                          dayOfWeek: [
                            "Monday",
                            "Tuesday",
                            "Wednesday",
                            "Thursday",
                            "Friday",
                            "Saturday",
                          ],
                          opens: "19:00",
                          closes: "23:00",
                        },
                      ],
                      founder: { "@id": doctorId },
                    },
                    {
                      "@type": "Person",
                      "@id": doctorId,
                      name: "Dr. Naseem Ahmed Khan",
                      jobTitle: "Homeopath & Physiotherapist",
                      url: aboutUrl,
                      telephone: "+92 315 2968384",
                      email: "rahatphysio9@gmail.com",
                      worksFor: { "@id": clinicId },
                    },
                  ],
                },
              },
            ]
          : []),
      ],
      links: canonical ? [{ rel: "canonical", href: canonical }] : [],
    };
  },
  component: Index,
});

// Scroll to the top only on the very first home load of the session — later
// client-side returns to "/" keep the browser's scroll restoration, and a
// deep link with a #hash must never be overridden.
let isFirstHomeLoad = true;

function Index() {
  useEffect(() => {
    if (!isFirstHomeLoad || window.location.hash) return;
    isFirstHomeLoad = false;
    window.scrollTo({ top: 0, left: 0, behavior: "instant" });
  }, []);

  return (
    <div className="relative min-h-screen bg-black text-white selection:bg-emerald-500/30 selection:text-emerald-200">
      <ScrollProgressHUD />
      <BackgroundAura />

      <main className="relative z-10">
        <Nav />
        <LandingHero />
        <ClinicStatsBar />
        <AboutSection />
        <FeaturedVideoSection />
        <LandingServicesSection />
        <LandingBookingSection />
        <LandingDarkWrap id="products">
          <ConsultationProducts />
        </LandingDarkWrap>
        <LandingDarkWrap>
          <DiseasesSection />
        </LandingDarkWrap>
        <LandingDarkWrap id="videos">
          <VideoGallery />
        </LandingDarkWrap>
        <LandingDarkWrap id="reviews">
          <ReviewsSection />
        </LandingDarkWrap>
        <ContactSection />
      </main>

      <FloatingDock />
      <SiteFooter dark />
    </div>
  );
}
