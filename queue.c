/*
 * Bank Queue Management System
 * ----------------------------
 * A beginner-friendly C program that simulates a bank waiting line
 * using a circular Queue data structure.
 *
 * Principle: FIFO (First In, First Out)
 * The first customer to join the queue is the first one to be served.
 */

#include <stdio.h>
#include <string.h>

/* Maximum number of customers allowed in the queue at one time */
#define MAX_QUEUE_SIZE 50

/* Maximum length of a customer's name (including null terminator) */
#define MAX_NAME_LENGTH 50

/* Structure to represent a single customer */
typedef struct {
    int token;
    char name[MAX_NAME_LENGTH];
} Customer;

/* Queue variables (global for simplicity in this beginner example) */
Customer queue[MAX_QUEUE_SIZE];
int front = 0;       /* Index of the next customer to be served */
int rear = -1;       /* Index of the most recently added customer */
int count = 0;       /* Current number of waiting customers */
int nextToken = 1;   /* Auto-incrementing token number for each new customer */

/* Helper function: removes leftover characters from input buffer */
void clearInputBuffer(void) {
    int ch;
    while ((ch = getchar()) != '\n' && ch != EOF) {
        /* Discard extra characters */
    }
}

/* Check if the queue is full */
int isFull(void) {
    return count == MAX_QUEUE_SIZE;
}

/* Check if the queue is empty */
int isEmpty(void) {
    return count == 0;
}

/* 1. Enqueue: Add a new customer to the back (rear) of the queue */
void enqueue(void) {
    char name[MAX_NAME_LENGTH];
    size_t len;

    if (isFull()) {
        printf("\nQueue is full! Please wait until a customer is served.\n");
        return;
    }

    printf("\nEnter customer name: ");
    if (fgets(name, sizeof(name), stdin) == NULL) {
        printf("Error reading name.\n");
        return;
    }

    /* Remove the trailing newline character, or clear extra characters if name was too long */
    len = strlen(name);
    if (len > 0 && name[len - 1] == '\n') {
        name[len - 1] = '\0';
        len--;
    } else if (!feof(stdin)) {
        clearInputBuffer();
    }

    /* Make sure the name is not empty */
    if (len == 0) {
        printf("Customer name cannot be empty. Customer not added.\n");
        return;
    }

    /* Move rear forward (wrapping around using modulo) and store the customer */
    rear = (rear + 1) % MAX_QUEUE_SIZE;
    queue[rear].token = nextToken++;
    strcpy(queue[rear].name, name);
    count++;

    printf("Customer added! Token #%d - %s\n", queue[rear].token, queue[rear].name);
}

/* 2. Dequeue: Serve and remove the customer at the front of the queue */
void dequeue(void) {
    Customer served;

    if (isEmpty()) {
        printf("\nQueue is empty! No customers waiting to be served.\n");
        return;
    }

    /* Get the customer at the front (FIFO: oldest waiting customer) */
    served = queue[front];

    /* Move front forward (wrapping around using modulo) */
    front = (front + 1) % MAX_QUEUE_SIZE;
    count--;

    printf("\nNow serving Token #%d - %s\n", served.token, served.name);
}

/* 3. Display: Show all customers currently waiting in FIFO order */
void displayQueue(void) {
    int i;
    int index;

    if (isEmpty()) {
        printf("\nNo customers are currently waiting in the queue.\n");
        return;
    }

    printf("\n--- Waiting Customers (Front to Rear) ---\n");
    for (i = 0; i < count; i++) {
        index = (front + i) % MAX_QUEUE_SIZE;
        printf("%d. Token #%d - %s\n", i + 1, queue[index].token, queue[index].name);
    }
    printf("-----------------------------------------\n");
}

/* 4. Peek: Show the next customer to be served without removing them */
void peek(void) {
    if (isEmpty()) {
        printf("\nQueue is empty! There is no next customer.\n");
        return;
    }

    printf("\nNext customer to be served: Token #%d - %s\n",
           queue[front].token, queue[front].name);
}

/* 5. Count: Display the total number of waiting customers */
void displayCount(void) {
    printf("\nTotal waiting customers: %d\n", count);
}

/* Display the program menu */
void printMenu(void) {
    printf("\n==============================\n");
    printf("  Bank Queue Management System\n");
    printf("==============================\n");
    printf("1. Add a customer (Enqueue)\n");
    printf("2. Serve next customer (Dequeue)\n");
    printf("3. Display all waiting customers\n");
    printf("4. Show next customer (Peek)\n");
    printf("5. Show total waiting customers\n");
    printf("6. Exit\n");
    printf("Enter your choice (1-6): ");
}

/* Main function: runs the menu loop */
int main(void) {
    int choice;
    int status;

    while (1) {
        printMenu();

        /* Read menu choice safely and handle EOF or non-numeric input */
        status = scanf("%d", &choice);
        if (status == EOF) {
            printf("\nEnd of input reached. Exiting Bank Queue Management System.\n");
            return 0;
        }
        if (status != 1) {
            clearInputBuffer();
            printf("\nInvalid input! Please enter a number from 1 to 6.\n");
            continue;
        }
        clearInputBuffer();

        switch (choice) {
            case 1:
                enqueue();
                break;
            case 2:
                dequeue();
                break;
            case 3:
                displayQueue();
                break;
            case 4:
                peek();
                break;
            case 5:
                displayCount();
                break;
            case 6:
                printf("\nExiting Bank Queue Management System. Goodbye!\n");
                return 0;
            default:
                printf("\nInvalid choice! Please select an option from 1 to 6.\n");
        }
    }
}
