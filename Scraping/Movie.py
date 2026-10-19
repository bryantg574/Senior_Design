from playwright.sync_api import sync_playwright
from bs4 import BeautifulSoup
import csv
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

# removed URLS of websites used to scrape


def fetch_film_tickets(movie_data):
    """
    Visits the individual film page using Playwright to wait for React 
    to render the ticket links, mapped to Venue, Date, and Time.
    """
    # Half second pause to prevent hammering the server
    time.sleep(0.5)
    film_url = movie_data["Film URL"]
    
    try:
        with sync_playwright() as p:
            # Launching a browser per thread
            browser = p.chromium.launch(headless=True)
            page = browser.new_page()
            page.route("**/*", lambda route: route.abort() if route.request.resource_type in ["image", "media", "font"] else route.continue_())
            page.goto(film_url, wait_until="domcontentloaded")
            try:
                page.wait_for_selector('div[class*="timeline"]', timeout=5000)
            except:
                pass
            html_content = page.content()
            browser.close()

        # Parse the fully rendered HTML with your existing BeautifulSoup logic
        soup = BeautifulSoup(html_content, 'html.parser')
        ticket_data = []
        
        timeline = soup.find('div', class_=lambda c: c and 'timeline' in c)
        
        if timeline:
            date_groups = timeline.find_all('div', class_=lambda c: c and 'timelineGroup' in c)
            
            for group in date_groups:
                # Grab Date
                date_bold = group.find('span', class_=lambda c: c and 'timelineDateBold' in c)
                date_day = group.find('span', class_=lambda c: c and 'timelineDateDay' in c)
                date_text = f"{date_bold.get_text(strip=True)}, {date_day.get_text(strip=True)}" if (date_bold and date_day) else "Unknown Date"
                
                screenings = group.find_all('div', class_=lambda c: c and 'screeningListItem' in c)
                
                for screening in screenings:
                    # Grab Venue Name specifically for this showtime block
                    venue_elem = screening.find('a', class_=lambda c: c and 'metadataText' in c)
                    if not venue_elem:
                        venue_elem = screening.find('span', class_=lambda c: c and 'metadataText' in c)
                    venue_name = venue_elem.get_text(strip=True) if venue_elem else "Unknown Venue"
                    
                    # Grab the Time and Ticket Link
                    btn_container = screening.find('div', class_=lambda c: c and 'screeningTimeButtons' in c)
                    if btn_container:
                        link_tag = btn_container.find('a', href=True)
                        if link_tag:
                            ticket_url = link_tag['href']
                            
                            time_span = link_tag.find('span', class_=lambda c: c and 'Button-label' in c)
                            time_text = time_span.get_text(strip=True) if time_span else "Unknown Time"
                            
                            # Format: [Venue Name | Date @ Time] URL
                            formatted_entry = f"[{venue_name} | {date_text} @ {time_text}] {ticket_url}"
                            ticket_data.append(formatted_entry)
        
        unique_tickets = list(dict.fromkeys(ticket_data))
        movie_data["Ticket Links"] = " || ".join(unique_tickets) if unique_tickets else "No upcoming screenings found"
            
    except Exception as e:
        movie_data["Ticket Links"] = f"Error: {e}"
        
    return movie_data


# --- playwrright extract ---
def scrape_master(url="InsertUrl"):
    html_content = ""
    
    print("STAGE 1: Launching Playwright to render React frontend...")
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        page = browser.new_page()
        
        # Block images and fonts
        page.route("**/*", lambda route: route.abort() if route.request.resource_type in ["image", "media", "font"] else route.continue_())
        
        page.goto(url, wait_until="networkidle")
        
        print("Scrolling to load all movies (this may take a minute)...")
        previous_count = 0
        consecutive_failures = 0
        max_failures = 4 
        
        while consecutive_failures < max_failures:
            # Force the browser to evaluate the scroll height
            page.evaluate("window.scrollTo(0, document.body.scrollHeight)")
            page.wait_for_timeout(1500)
            current_count = page.locator('a[href^="/film/"]').count()
            if current_count == previous_count:
                consecutive_failures += 1
            else:
                consecutive_failures = 0
                print(f"Loaded {current_count} movies...")
            previous_count = current_count
        print("Finished scrolling. Capturing HTML and closing browser...")
        html_content = page.content()
        browser.close()

    print("\nParsing HTML with BeautifulSoup...")
    soup = BeautifulSoup(html_content, 'html.parser')
    
    film_links = soup.find_all('a', href=lambda href: href and href.startswith('/film/'))
    tasks = []
    seen_urls = set()
    
    for link in film_links[:5]: # Note: Currently sliced to 5 for testing
        film_url = "instertURL" + link.get('href', '')
        
        if film_url in seen_urls:
            continue
        seen_urls.add(film_url)
        
        # Extraction just Title and Year
        title_elem = link.select_one('p[class*="filmCardTitle"]')
        title = title_elem.get_text(strip=True) if title_elem else "Unknown Title"
        year_elem = link.select_one('p[class*="filmCardYear"]')
        year = year_elem.get_text(strip=True) if year_elem else "N/A"
        
        movie_data = {
            "Title": title,
            "Year": year,
            "Film URL": film_url
        }
        
        tasks.append(movie_data)
        
    print(f"\nSTAGE 2: Launching 5 concurrent threads to fetch tickets for {len(tasks)} movies...")
    results = []
    
    with ThreadPoolExecutor(max_workers=5) as executor:
        future_to_movie = {executor.submit(fetch_film_tickets, m_data): m_data for m_data in tasks}
        
        for i, future in enumerate(as_completed(future_to_movie), 1):
            completed_data = future.result()
            results.append(completed_data)
            print(f"[{i}/{len(tasks)}] Tickets secured for: {completed_data['Title']}")
            
    return results

# csv export
def save_to_csv(films, filename="movie_base_dataset.csv"):
    if not films:
        print("No data to save.")
        return
        
    # Updated headers to reflect the lean dataset
    headers = ["Title", "Year", "Ticket Links", "Film URL"]
    
    with open(filename, mode='w', newline='', encoding='utf-8') as file:
        writer = csv.DictWriter(file, fieldnames=headers)
        writer.writeheader()
        writer.writerows(films)
        
    print(f"\nSuccess! Saved {len(films)} fully structured records to {filename}")

if __name__ == "__main__":
    master_data = scrape_master()
    save_to_csv(master_data)