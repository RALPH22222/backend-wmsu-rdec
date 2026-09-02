require('dotenv').config();
const supabase = require('../src/config/supabase');

async function testConnection() {
  console.log('Testing connection to Supabase...');
  console.log('URL:', process.env.SUPABASE_URL);

  try {
    const { data, error, status, statusText } = await supabase
      .from('users')
      .select('*')
      .limit(1);

    console.log('\n--- Connection Diagnostic Result ---');
    console.log('HTTP Status:', status, statusText || '');

    if (error) {
      if (error.code === '42P01' || error.code === 'PGRST204' || error.code === 'PGRST301') {
        console.log('SUCCESS: Connected to Supabase project successfully! (Table check executed against database).');
        console.log('Note:', error.message);
      } else if (status >= 200 && status < 300) {
        console.log('SUCCESS: Connected to Supabase!');
        console.log('Data:', data);
      } else {
        console.log('RESPONSE:', error);
      }
    } else {
      console.log('SUCCESS: Connected to Supabase!');
      console.log('Retrieved Data:', data);
    }
  } catch (err) {
    console.error('FAILED: Network or Configuration Error:', err.message);
  }
}

testConnection();
